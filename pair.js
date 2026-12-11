
const { makeid } = require('./id');
const express = require('express');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const crypto = require('crypto');

const connectDB = require('./db');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  Browsers,
  delay,
  makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');

const router = express.Router();

const tempDir = path.join(__dirname, 'temp');
const logger = pino({ level: 'silent' });

if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
}

function removeFile(folder) {
  try {
    if (fs.existsSync(folder)) {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  } catch (error) {
    console.error('[CLEANUP] Failed:', error.message);
  }
}

router.get('/', async (req, res) => {
  const id = makeid();
  const sessionPath = path.join(tempDir, id);

  let num = String(req.query.number || '').replace(/[^0-9]/g, '');

  if (!num) {
    return res.status(400).json({
      error: 'Missing number. Example: ?number=254712345678'
    });
  }

  if (num.length < 10 || num.length > 15) {
    return res.status(400).json({
      error: 'Invalid phone number. Use international format without +.'
    });
  }

  fs.mkdirSync(sessionPath, { recursive: true });

  const sessionId = crypto.randomBytes(16).toString('hex');
  const shortSession = `kish_${sessionId}`;

  let socketCount = 0;
  let pairingCodeRequested = false;
  let finished = false;
  let deliveryComplete = false;
  let deliveryPromise = null;

  async function deliverSession(client, state, saveCreds) {
    if (finished || deliveryComplete) return;

    if (deliveryPromise) {
      return deliveryPromise;
    }

    deliveryPromise = (async () => {
      try {
        console.log('[SESSION] Starting session generation...');

        // Make sure the latest credentials are persisted.
        await saveCreds();

        const credsPath = path.join(sessionPath, 'creds.json');

        if (!fs.existsSync(credsPath)) {
          throw new Error('Credentials file was not created.');
        }

        const raw = fs.readFileSync(credsPath, 'utf8');

        if (!raw.trim()) {
          throw new Error('Credentials file is empty.');
        }

        const sessionData = JSON.parse(raw);

        if (!sessionData.me || !sessionData.me.id) {
          throw new Error('Paired WhatsApp identity is missing from credentials.');
        }

        console.log('[SESSION] Credentials saved successfully.');

        const db = await connectDB();

        // Avoid creating duplicate session records during retries.
        await db.collection('sessions').updateOne(
          { id: sessionId },
          {
            $setOnInsert: {
              id: sessionId,
              session: sessionData,
              createdAt: new Date()
            }
          },
          { upsert: true }
        );

        console.log('[SESSION] Saved to MongoDB:', sessionId);

        const recipient = client.user && client.user.id;

        if (!recipient) {
          throw new Error('WhatsApp user ID is unavailable.');
        }

        // Retry message delivery in case WhatsApp temporarily rejects it.
        let firstMessage;

        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            firstMessage = await client.sendMessage(recipient, {
              text: 'Generating your session, please wait...'
            });
            break;
          } catch (error) {
            console.error(
              `[MESSAGE] Initial message attempt ${attempt} failed:`,
              error.message
            );

            if (attempt === 3) throw error;
            await delay(2000);
          }
        }

        let sessionMessage;

        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            sessionMessage = await client.sendMessage(recipient, {
              text: shortSession
            });
            break;
          } catch (error) {
            console.error(
              `[MESSAGE] Session ID attempt ${attempt} failed:`,
              error.message
            );

            if (attempt === 3) throw error;
            await delay(2000);
          }
        }

        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await client.sendMessage(
              recipient,
              {
                text:
                  'Kish-MD has been linked to your WhatsApp account!\n\n' +
                  'Do NOT share this session ID with anyone.\n\n' +
                  'Paste it in SESSION during deploy.\n\n' +
                  `Example:\nSESSION=${shortSession}`
              },
              { quoted: sessionMessage || firstMessage }
            );

            break;
          } catch (error) {
            console.error(
              `[MESSAGE] Confirmation attempt ${attempt} failed:`,
              error.message
            );

            if (attempt === 3) throw error;
            await delay(2000);
          }
        }

        deliveryComplete = true;
        finished = true;

        console.log('[SUCCESS] Session ID delivered:', shortSession);

        await delay(2000);

        try {
          client.ws.close();
        } catch (error) {
          console.log('[SOCKET] Close:', error.message);
        }

        await delay(1500);
        removeFile(sessionPath);

      } catch (error) {
        console.error('[SESSION GENERATION ERROR]', error);

        // Allow a subsequent successful connection to retry delivery.
        deliveryPromise = null;

        try {
          client.ws.close();
        } catch (_) {}
      }
    })();

    return deliveryPromise;
  }

  async function startSocket() {
    if (finished) return;

    socketCount++;

    const currentSocketNumber = socketCount;

    console.log(`[SOCKET] Starting socket #${currentSocketNumber}`);

    let client;

    try {
      const { state, saveCreds } =
        await useMultiFileAuthState(sessionPath);

      console.log('[AUTH] Registered:', state.creds.registered);
      console.log('[AUTH] Identity present:', Boolean(state.creds.me?.id));

      client = makeWASocket({
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger)
        },

        logger,
        browser: Browsers.windows('Edge'),
        printQRInTerminal: false,
        markOnlineOnConnect: true,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 15000
      });

      let closeHandled = false;

      const watchdog = setTimeout(() => {
        if (!finished) {
          console.error(
            `[WATCHDOG] Socket #${currentSocketNumber} timed out. Restarting...`
          );

          try {
            client.ws.close();
          } catch (_) {}
        }
      }, 60000);

      client.ev.process(async (events) => {
        try {
          // IMPORTANT:
          // Persist credentials BEFORE processing the 515 close event.
          if (events['creds.update']) {
            await saveCreds();
            console.log('[AUTH] Credentials persisted.');
          }

          const update = events['connection.update'];

          if (!update) return;

          const {
            connection,
            lastDisconnect,
            isNewLogin
          } = update;

          if (isNewLogin) {
            console.log('[AUTH] WhatsApp reports a new login.');

            // Persist the freshly paired credentials immediately.
            await saveCreds();

            console.log('[AUTH] New-login credentials saved.');
          }

          if (connection === 'connecting') {
            console.log(
              `[SOCKET] #${currentSocketNumber} connecting...`
            );
          }

          if (connection === 'open') {
            clearTimeout(watchdog);

            console.log(
              `[SUCCESS] Socket #${currentSocketNumber} is OPEN.`
            );

            console.log('[WHATSAPP] Logged in as:', client.user?.id);

            if (!deliveryComplete) {
              void deliverSession(client, state, saveCreds);
            }
          }

          if (connection === 'close') {
            clearTimeout(watchdog);

            if (closeHandled || finished) return;

            closeHandled = true;

            const code =
              lastDisconnect?.error?.output?.statusCode ||
              lastDisconnect?.error?.statusCode;

            const message =
              lastDisconnect?.error?.message || 'Unknown disconnect';

            console.error('[SOCKET] Connection closed.');
            console.error('[SOCKET] Status code:', code);
            console.error('[SOCKET] Reason:', message);

            if (code === 401) {
              console.error(
                '[AUTH] WhatsApp logged out. A new pairing is required.'
              );

              finished = true;
              removeFile(sessionPath);
              return;
            }

            if (code === 440) {
              console.error(
                '[AUTH] Connection replaced by another linked session.'
              );
            }

            // 515 means restart the socket with the saved credentials.
            if (code === 515) {
              console.log(
                '[RECONNECT] Restart required. Reusing saved credentials.'
              );
            } else {
              console.log('[RECONNECT] Retrying connection...');
            }

            // Do not delete the authentication folder here.
            // The next socket must load the newly saved credentials.
            await delay(code === 515 ? 250 : 3000);

            if (!finished) {
              void startSocket().catch(error => {
                console.error('[RECONNECT ERROR]', error);
              });
            }
          }

        } catch (error) {
          console.error('[EVENT PROCESSING ERROR]', error);
        }
      });

      // Request a pairing code only once, on the initial socket.
      if (
        !state.creds.registered &&
        !pairingCodeRequested &&
        currentSocketNumber === 1
      ) {
        pairingCodeRequested = true;

        console.log('[PAIRING] Requesting pairing code...');

        const code = await client.requestPairingCode(num, 'KISHTECH');

        console.log('[PAIRING] Code generated successfully.');

        if (!res.headersSent) {
          res.json({ code });
        }
      }

    } catch (error) {
      console.error(
        `[SOCKET #${currentSocketNumber} ERROR]`,
        error
      );

      if (currentSocketNumber === 1 && !res.headersSent) {
        finished = true;
        removeFile(sessionPath);

        return res.status(500).json({
          code: 'Service Currently Unavailable',
          error: error.message
        });
      }

      if (!finished) {
        await delay(3000);
        void startSocket().catch(err => {
          console.error('[RESTART ERROR]', err);
        });
      }
    }
  }

  await startSocket();
});

module.exports = router;
