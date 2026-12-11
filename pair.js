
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

const logger = pino({ level: 'silent' });

function getStatusCode(error) {
  return error?.output?.statusCode ||
    error?.statusCode ||
    null;
}

function getErrorMessage(error) {
  return error?.message || String(error || 'Unknown error');
}

router.get('/', async (req, res) => {
  const id = makeid();

  let num = String(req.query.number || '');
  num = num.replace(/[^0-9]/g, '');

  if (!num) {
    return res.status(400).json({
      error: 'Missing number. Example: ?number=254712345678'
    });
  }

  if (num.length < 8 || num.length > 15) {
    return res.status(400).json({
      error: 'Invalid phone number. Include country code.'
    });
  }

  const sessionPath = path.join(tempDir, id);

  let client = null;
  let state = null;
  let saveCreds = null;

  let finished = false;
  let socketClosed = false;
  let pairingRequested = false;
  let pairingCodeSent = false;
  let sessionSaved = false;
  let restartInProgress = false;

  let socketGeneration = 0;
  let pendingCredsWrite = Promise.resolve();

  function sendResponse(status, data) {
    if (res.headersSent || res.destroyed) return;

    res.status(status).json(data);
  }

  /*
   * Serialize credential writes.
   */
  function queueCredsSave() {
    pendingCredsWrite = pendingCredsWrite
      .then(async () => {
        if (saveCreds) {
          await saveCreds();
        }
      })
      .catch(error => {
        console.error(
          '❌ Credential save error:',
          error
        );
      });

    return pendingCredsWrite;
  }

  async function flushCreds() {
    await pendingCredsWrite;
  }

  /*
   * Safely close the current socket.
   */
  function closeSocket() {
    if (!client || socketClosed) return;

    socketClosed = true;

    try {
      client.end(new Error('Pairing operation finished'));
    } catch (error) {
      console.error(
        'Socket shutdown error:',
        error.message
      );
    }
  }

  /*
   * Finish a failed pairing operation.
   */
  async function finishFailure(message, status = 503) {
    if (finished) return;

    finished = true;

    console.error('❌ Pairing failed:', message);

    closeSocket();

    await flushCreds();

    sendResponse(status, {
      error: message
    });
  }

  /*
   * Generate and save the session after WhatsApp
   * confirms a successful connection.
   */
  async function saveSession() {
    if (finished || sessionSaved) return;

    if (!state?.creds?.registered || !client?.user) {
      return;
    }

    sessionSaved = true;

    try {
      console.log('✅ WhatsApp account registered');

      await flushCreds();

      const credsPath = path.join(
        sessionPath,
        'creds.json'
      );

      if (!fs.existsSync(credsPath)) {
        throw new Error('Credentials file not found');
      }

      const raw = await fs.promises.readFile(
        credsPath,
        'utf8'
      );

      if (!raw || raw.length < 100) {
        throw new Error('Credentials file is incomplete');
      }

      const sessionData = JSON.parse(raw);

      const db = await connectDB();

      const sessionId = crypto.randomBytes(16).toString('hex');
      const shortSession = 'kish_' + sessionId;

      await db.collection('sessions').insertOne({
        id: sessionId,
        session: sessionData
      });

      console.log(
        '💾 Session saved:',
        shortSession
      );

      /*
       * Deliver the session to the linked WhatsApp account.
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

        console.log('📩 Session delivered successfully');

      } catch (messageError) {
        console.error(
          'Session saved, but message delivery failed:',
          messageError.message
        );
      }

      finished = true;

      sendResponse(200, {
        status: 'success',
        message: 'WhatsApp linked successfully',
        session: shortSession
      });

      closeSocket();

    } catch (error) {
      console.error(
        '❌ Session generation error:',
        error
      );

      sessionSaved = false;

      await finishFailure(
        'WhatsApp connected, but session generation failed.'
      );
    }
  }

  /*
   * Wait for the WebSocket to become ready.
   * Check every 250ms instead of using one fixed delay.
   */
  async function waitForSocket(socket, generation) {
    const maxWait = 20000;
    const interval = 250;
    const started = Date.now();

    while (Date.now() - started < maxWait) {
      if (
        finished ||
        socketClosed ||
        generation !== socketGeneration
      ) {
        return false;
      }

      if (socket.ws.readyState === 1) {
        return true;
      }

      if (
        socket.ws.readyState === 2 ||
        socket.ws.readyState === 3
      ) {
        return false;
      }

      await delay(interval);
    }

    return socket.ws.readyState === 1;
  }

  /*
   * Request the custom KISHTECH pairing code.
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
      console.log('⏳ Waiting for WhatsApp socket...');

      const ready = await waitForSocket(
        socket,
        generation
      );

      if (
        finished ||
        socketClosed ||
        generation !== socketGeneration
      ) {
        return;
      }

      if (!ready) {
        throw new Error(
          'WhatsApp connection did not become ready within 20 seconds'
        );
      }

      if (state.creds.registered) {
        console.log('ℹ️ Account already registered');
        return;
      }

      console.log(
        '📲 Requesting KISHTECH pairing code...'
      );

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

      console.log('✅ KISHTECH pairing code generated');

      sendResponse(200, {
        code
      });

    } catch (error) {
      console.error(
        '❌ Pairing code request failed:',
        error
      );

      const status = getStatusCode(error);

      await finishFailure(
        status === 405
          ? 'WhatsApp rejected the connection (405). Please try again later.'
          : 'Unable to generate pairing code: ' +
            getErrorMessage(error)
      );
    }
  }

  /*
   * Start a WhatsApp socket.
   * Only one socket may be active for this request.
   */
  async function startSocket() {
    if (finished || restartInProgress) return;

    restartInProgress = true;
    socketClosed = false;

    const generation = ++socketGeneration;

    try {
      await fs.promises.mkdir(sessionPath, {
        recursive: true
      });

      const auth = await useMultiFileAuthState(
        sessionPath
      );

      state = auth.state;
      saveCreds = auth.saveCreds;

      if (
        finished ||
        generation !== socketGeneration
      ) {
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
       * Persist updated authentication credentials.
       */
      socket.ev.on('creds.update', () => {
        queueCredsSave();
      });

      /*
       * Monitor WhatsApp connection events.
       */
      socket.ev.on(
        'connection.update',
        async update => {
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
            console.log(
              '🔄 Connecting to WhatsApp...'
            );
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
             * Handle the 515 restart request.
             */
            if (status === 515) {
              console.log(
                '🔁 WhatsApp requested socket restart'
              );

              await flushCreds();
              await delay(1000);

              if (!finished) {
                await startSocket();
              }

              return;
            }

            /*
             * Do not loop indefinitely on 405 or other
             * unexpected connection failures.
             */
            await finishFailure(
              status === 405
                ? 'WhatsApp rejected the connection (405). Please try again.'
                : 'WhatsApp connection closed. Please generate a new code.'
            );
          }
        }
      );

      restartInProgress = false;

      /*
       * Request a pairing code for unregistered accounts.
       */
      if (!state.creds.registered && !pairingCodeSent) {
        requestCode(socket, generation).catch(error => {
          console.error(
            'Pairing flow error:',
            error
          );
        });
      }

    } catch (error) {
      restartInProgress = false;

      console.error(
        '❌ Socket startup error:',
        error
      );

      await finishFailure(
        'Unable to start WhatsApp connection.'
      );
    }
  }

  /*
   * Begin pairing.
   */
  try {
    console.log(
      '🚀 Starting pairing for:',
      num
    );

    await startSocket();

  } catch (error) {
    console.error(
      '❌ Fatal pairing error:',
      error
    );

    await finishFailure(
      'Pairing service is currently unavailable.'
    );
  }
});

module.exports = router;
