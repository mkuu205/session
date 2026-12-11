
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

if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
}

/*
 * Remove only old directories when the application starts.
 * Never delete an active authentication directory during pairing.
 */
function cleanOldSessions() {
  try {
    const entries = fs.readdirSync(tempDir);

    for (const entry of entries) {
      const entryPath = path.join(tempDir, entry);

      try {
        const stats = fs.statSync(entryPath);

        if (
          stats.isDirectory() &&
          Date.now() - stats.mtimeMs > 24 * 60 * 60 * 1000
        ) {
          fs.rmSync(entryPath, {
            recursive: true,
            force: true
          });

          console.log('🧹 Removed old temporary session:', entry);
        }
      } catch (err) {
        console.error('Temporary cleanup error:', err.message);
      }
    }
  } catch (err) {
    console.error('Session cleanup error:', err.message);
  }
}

cleanOldSessions();

const logger = pino({ level: 'silent' });

function getStatusCode(error) {
  return (
    error?.output?.statusCode ||
    error?.statusCode ||
    error?.data?.statusCode ||
    null
  );
}

function getErrorMessage(error) {
  return error?.message || String(error || 'Unknown error');
}

router.get('/', async (req, res) => {
  const id = makeid();

  let num = String(req.query.number || '');
  num = num.replace(/[^0-9]/g, '');

  if (!num) {
    return res.status(400).send({
      error: 'Missing number. Example: ?number=254712345678'
    });
  }

  if (num.length < 8 || num.length > 15) {
    return res.status(400).send({
      error: 'Invalid phone number. Include the country code.'
    });
  }

  const sessionPath = path.join(tempDir, id);

  let client = null;
  let finished = false;
  let pairingRequested = false;
  let pairingCodeSent = false;
  let sessionSaved = false;
  let restartInProgress = false;
  let socketClosed = false;
  let pendingCredsWrite = Promise.resolve();

  let state = null;
  let saveCreds = null;

  let socketGeneration = 0;

  /*
   * Ensure each HTTP response is sent only once.
   */
  function sendResponse(status, data) {
    if (res.headersSent || res.destroyed) return;

    res.status(status).json(data);
  }

  /*
   * Serialize credential writes.
   * This prevents overlapping saveCreds operations.
   */
  function queueCredsSave() {
    pendingCredsWrite = pendingCredsWrite
      .then(async () => {
        if (saveCreds) {
          await saveCreds();
        }
      })
      .catch(err => {
        console.error('❌ Credential save error:', err);
      });

    return pendingCredsWrite;
  }

  /*
   * Wait for pending credential writes.
   */
  async function flushCreds() {
    await pendingCredsWrite;
  }

  /*
   * End the operation without deleting files that
   * Baileys may still need.
   */
  async function finishFailure(message, status = 503) {
    if (finished) return;

    finished = true;

    console.error('❌ Pairing failed:', message);

    try {
      if (client && !socketClosed) {
        client.end(new Error('Pairing operation finished'));
      }
    } catch (err) {
      console.error('Socket shutdown error:', err.message);
    }

    await flushCreds();

    sendResponse(status, {
      error: message
    });
  }

  /*
   * Save the generated session.
   */
  async function saveSession() {
    if (finished || sessionSaved) return;

    if (!client?.user || !state?.creds?.registered) {
      console.log('⏳ Waiting for WhatsApp registration...');
      return;
    }

    sessionSaved = true;

    try {
      console.log('✅ WhatsApp account registered');

      await flushCreds();

      const credsPath = path.join(sessionPath, 'creds.json');

      if (!fs.existsSync(credsPath)) {
        throw new Error('Credentials file was not created');
      }

      const raw = await fs.promises.readFile(credsPath, 'utf8');

      if (!raw || raw.length < 100) {
        throw new Error('Credentials file is empty or incomplete');
      }

      const sessionData = JSON.parse(raw);

      const db = await connectDB();

      const sessionId = crypto.randomBytes(16).toString('hex');
      const shortSession = 'kish_' + sessionId;

      await db.collection('sessions').insertOne({
        id: sessionId,
        session: sessionData
      });

      console.log('💾 Session saved to MongoDB:', shortSession);

      /*
       * Send the session to the linked WhatsApp account.
       * A messaging failure must not invalidate the saved session.
       */
      try {
        await client.sendMessage(client.user.id, {
          text: 'Generating your session, please wait...'
        });

        const sessionMessage = await client.sendMessage(
          client.user.id,
          {
            text: shortSession
          }
        );

        await client.sendMessage(
          client.user.id,
          {
            text:
              'Kish-MD has been linked to your WhatsApp account!\n\n' +
              'Do NOT share this session ID with anyone.\n\n' +
              'Paste it in SESSION during deploy.\n\n' +
              'Example:\nSESSION=' + shortSession
          },
          {
            quoted: sessionMessage
          }
        );

        console.log('📩 Session delivered to WhatsApp');
      } catch (messageError) {
        console.error(
          'Session saved, but WhatsApp message failed:',
          messageError.message
        );
      }

      finished = true;

      sendResponse(200, {
        status: 'success',
        message: 'WhatsApp linked successfully',
        session: shortSession
      });

      /*
       * Close the socket after session generation.
       * Do not delete the auth directory here.
       */
      try {
        client.end(new Error('Session generation completed'));
      } catch (err) {
        console.error('Socket close error:', err.message);
      }

    } catch (err) {
      console.error('❌ Session generation error:', err);

      sessionSaved = false;

      await finishFailure(
        'WhatsApp linked, but session generation failed.'
      );
    }
  }

  /*
   * Request one pairing code per operation.
   */
  async function requestCode(socket, generation) {
    if (
      finished ||
      pairingRequested ||
      pairingCodeSent ||
      socketClosed ||
      generation !== socketGeneration
    ) {
      return;
    }

    pairingRequested = true;

    try {
      /*
       * Allow the WebSocket handshake to complete.
       */
      await delay(3000);

      if (
        finished ||
        socketClosed ||
        generation !== socketGeneration
      ) {
        return;
      }

      /*
       * WebSocket readyState:
       * 0 = CONNECTING
       * 1 = OPEN
       * 2 = CLOSING
       * 3 = CLOSED
       */
      if (socket.ws.readyState !== 1) {
        pairingRequested = false;

        console.log(
          '⚠️ Pairing request postponed: WebSocket is not open'
        );

        return;
      }

      if (socket.authState.creds.registered) {
        console.log('ℹ️ Account is already registered');
        return;
      }

      console.log('📲 Requesting WhatsApp pairing code...');

      const code = await socket.requestPairingCode(
        num,
        'KISHTECH'
      );

      if (
        finished ||
        socketClosed ||
        generation !== socketGeneration
      ) {
        return;
      }

      pairingCodeSent = true;

      console.log('✅ Pairing code generated');

      sendResponse(200, {
        code
      });

    } catch (err) {
      console.error('❌ Pairing code request failed:', err);

      pairingRequested = false;

      const status = getStatusCode(err);

      if (status === 428) {
        console.log(
          '⚠️ Pairing request attempted after connection closed'
        );
        return;
      }

      await finishFailure(
        'Unable to generate pairing code. Please try again.'
      );
    }
  }

  /*
   * Create exactly one socket at a time.
   */
  async function startSocket() {
    if (finished || restartInProgress) return;

    restartInProgress = true;
    socketClosed = false;

    const generation = ++socketGeneration;

    try {
      if (!fs.existsSync(sessionPath)) {
        fs.mkdirSync(sessionPath, { recursive: true });
      }

      const auth = await useMultiFileAuthState(sessionPath);

      state = auth.state;
      saveCreds = auth.saveCreds;

      if (finished || generation !== socketGeneration) {
        restartInProgress = false;
        return;
      }

      const socket = makeWASocket({
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(
            state.keys,
            logger
          )
        },

        printQRInTerminal: false,

        logger,

        browser: Browsers.windows('Edge'),

        markOnlineOnConnect: false,

        connectTimeoutMs: 60000,

        defaultQueryTimeoutMs: 60000,

        retryRequestDelayMs: 500
      });

      client = socket;

      /*
       * Save credentials whenever Baileys updates them.
       */
      socket.ev.on('creds.update', () => {
        queueCredsSave();
      });

      /*
       * Handle connection lifecycle.
       */
      socket.ev.on('connection.update', async update => {
        if (
          finished ||
          generation !== socketGeneration
        ) {
          return;
        }

        const {
          connection,
          lastDisconnect
        } = update;

        if (connection === 'connecting') {
          console.log('🔄 Connecting to WhatsApp...');
        }

        if (connection === 'open') {
          console.log('✅ Connection Open');

          restartInProgress = false;

          await saveSession();
        }

        if (connection === 'close') {
          socketClosed = true;
          restartInProgress = false;

          const error = lastDisconnect?.error;
          const status = getStatusCode(error);

          console.error(
            '❌ Connection closed:',
            status,
            getErrorMessage(error)
          );

          if (finished) return;

          /*
           * 515 means restart required.
           * Restart only after the previous socket has closed
           * and pending credential writes have completed.
           */
          if (status === 515) {
            console.log(
              '🔁 WhatsApp requested a socket restart'
            );

            await flushCreds();
            await delay(1500);

            if (!finished) {
              await startSocket();
            }

            return;
          }

          /*
           * Do not reconnect indefinitely after 405,
           * 401 or other terminal connection failures.
           */
          await finishFailure(
            status === 405
              ? 'WhatsApp rejected the connection (405). Please retry later.'
              : 'WhatsApp connection closed. Please request a new pairing code.'
          );
        }
      });

      restartInProgress = false;

      /*
       * Existing registered sessions do not need pairing.
       */
      if (!state.creds.registered && !pairingCodeSent) {
        requestCode(socket, generation).catch(err => {
          console.error('Pairing flow error:', err);
        });
      }

    } catch (err) {
      restartInProgress = false;

      console.error('❌ Socket startup failed:', err);

      await finishFailure(
        'Unable to start WhatsApp connection.'
      );
    }
  }

  /*
   * Start the pairing process.
   */
  try {
    console.log('🚀 Starting pairing for:', num);

    await startSocket();

  } catch (err) {
    console.error('Fatal pairing error:', err);

    await finishFailure(
      'Pairing service is currently unavailable.'
    );
  }
});

module.exports = router;
