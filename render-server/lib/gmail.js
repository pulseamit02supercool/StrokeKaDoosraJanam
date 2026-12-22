const crypto = require('node:crypto');
const { google } = require('googleapis');
const { toPlainText } = require('../../mailer');

// Abort any Gmail API call that hangs, so a stuck request can't stall the whole send batch
const GMAIL_TIMEOUT = { timeout: 30000 };

function getOAuthClient(req = null) {
  let redirectUri = '';
  if (process.env.APP_URL) {
    redirectUri = `${process.env.APP_URL}/api/auth/callback`;
  } else if (req) {
    const protocol = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
    const host = req.get('host') || req.headers.host;
    redirectUri = `${protocol}://${host}/api/auth/callback`;
  } else {
    redirectUri = process.env.NODE_ENV === 'development' 
      ? 'http://localhost:3000/api/auth/callback' 
      : 'https://streakclone.vercel.app/api/auth/callback';
  }

  const oAuth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    redirectUri
  );
  return oAuth2Client;
}

async function refreshAccessToken(refreshToken) {
  const oAuth2Client = getOAuthClient();
  oAuth2Client.setCredentials({ refresh_token: refreshToken });
  const { credentials } = await oAuth2Client.refreshAccessToken();
  return credentials.access_token;
}

/** Base64 in lines of 76 characters: mail servers may break the long lines of designed HTML. */
const mimePart = (type, content) => [
  `Content-Type: ${type}; charset=utf-8`,
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from(content).toString('base64').replace(/.{76}(?=.)/g, '$&\r\n')
].join('\r\n');

function buildRawEmail(to, subject, bodyHtml, threadId, messageId, senderName, senderEmail, references = null, cc = null, isHtmlMailer = false) {
  const utf8Subject = `=?utf-8?B?${Buffer.from(subject).toString('base64')}?=`;
  let messageParts = [
    `To: ${to}`
  ];

  if (cc) {
    messageParts.push(`Cc: ${cc}`);
  }

  messageParts.push(
    `Subject: ${utf8Subject}`,
    'MIME-Version: 1.0'
  );

  if (senderName && senderEmail) {
    const utf8SenderName = `=?utf-8?B?${Buffer.from(senderName).toString('base64')}?=`;
    messageParts.push(`From: ${utf8SenderName} <${senderEmail}>`);
  }

  if (threadId && messageId) {
    // Ensure messageId has angle brackets
    const formattedMessageId = (messageId.startsWith('<') && messageId.endsWith('>')) 
      ? messageId 
      : `<${messageId}>`;
    messageParts.push(`In-Reply-To: ${formattedMessageId}`);
    
    if (references) {
      messageParts.push(`References: ${references}`);
    } else {
      messageParts.push(`References: ${formattedMessageId}`);
    }
  }

  if (isHtmlMailer) {
    const boundary = `stroke_${crypto.randomUUID()}`;
    messageParts.push(
      `Content-Type: multipart/alternative; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      mimePart('text/plain', toPlainText(bodyHtml)),
      `--${boundary}`,
      mimePart('text/html', bodyHtml),
      `--${boundary}--`
    );
  } else {
    messageParts.push('Content-Type: text/html; charset=utf-8', '', bodyHtml);
  }

  const message = messageParts.join('\r\n');
  return Buffer.from(message)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function sendEmail(accessToken, to, subject, bodyHtml, threadId = null, replyToMessageId = null, senderName = null, senderEmail = null, cc = null, { isHtmlMailer = false } = {}) {
  const oAuth2Client = new google.auth.OAuth2();
  oAuth2Client.setCredentials({ access_token: accessToken });
  const gmail = google.gmail({ version: 'v1', auth: oAuth2Client });

  let finalSubject = subject;
  let finalReplyToMessageId = replyToMessageId;
  let references = '';

  // If threadId is provided, we MUST fetch it to get exact subject, In-Reply-To, and References for proper Gmail threading.
  if (threadId) {
    try {
      const threadRes = await gmail.users.threads.get({
        userId: 'me',
        id: threadId,
        format: 'metadata',
        metadataHeaders: ['Message-ID', 'References', 'Subject']
      }, GMAIL_TIMEOUT);
      if (threadRes.data.messages && threadRes.data.messages.length > 0) {
        // Use the exact subject of the original thread to prevent Gmail from breaking the thread
        const firstMsg = threadRes.data.messages[0];
        const subjectHeader = (firstMsg.payload.headers || []).find(h => h.name.toLowerCase() === 'subject');
        if (subjectHeader) {
          const origSubject = subjectHeader.value;
          if (!origSubject.toLowerCase().startsWith('re:')) {
            finalSubject = `Re: ${origSubject}`;
          } else {
            finalSubject = origSubject;
          }
        }

        // Always reply to the latest message in the thread
        const lastMsg = threadRes.data.messages[threadRes.data.messages.length - 1];
        const rfcHeader = (lastMsg.payload.headers || []).find(h => h.name.toLowerCase() === 'message-id');
        const refHeader = (lastMsg.payload.headers || []).find(h => h.name.toLowerCase() === 'references');
        
        if (rfcHeader) {
          finalReplyToMessageId = rfcHeader.value;
          references = refHeader ? `${refHeader.value} ${rfcHeader.value}` : rfcHeader.value;
        }
      }
    } catch (e) {
      console.error('Failed to auto-fetch thread details for perfect threading:', e.message);
    }
  }

  const raw = buildRawEmail(to, finalSubject, bodyHtml, threadId, finalReplyToMessageId, senderName, senderEmail, references, cc, isHtmlMailer);

  try {
    const res = await gmail.users.messages.send({
      userId: 'me',
      requestBody: {
        raw: raw,
        threadId: threadId || undefined
      }
    }, GMAIL_TIMEOUT);

    try {
      const msg = await gmail.users.messages.get({
        userId: 'me',
        id: res.data.id,
        format: 'metadata',
        metadataHeaders: ['Message-ID']
      }, GMAIL_TIMEOUT);
      const rfcHeader = msg.data.payload.headers.find(h => h.name.toLowerCase() === 'message-id');
      if (rfcHeader) {
        res.data.rfcMessageId = rfcHeader.value;
      }
    } catch (e) {
      console.error('Failed to fetch Message-ID for threading:', e.message);
    }

    return res.data;
  } catch (err) {
    console.error('Error sending email:', err);
    throw err;
  }
}

/**
 * True only for messages a machine clearly sent (out-of-office, bounces, no-reply).
 * Precedence: list/bulk and X-Auto-Response-Suppress are deliberately not used:
 * some mail systems and Google Groups add them to replies written by people.
 */
function isAutomatedMessage(getHeader, fromAddress) {
  const autoSubmitted = getHeader('auto-submitted').toLowerCase().trim();
  if (autoSubmitted && !autoSubmitted.startsWith('no')) return true;
  if (getHeader('x-autoreply') || getHeader('x-autorespond')) return true;
  if (getHeader('precedence').toLowerCase().trim() === 'auto_reply') return true;
  if (/^(automatic reply|auto-reply|autoreply|out of office)\b/i.test(getHeader('subject').trim())) return true;
  return /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply)@/.test(fromAddress);
}

/**
 * Whether someone other than the sender has replied in the thread.
 * Throws if Gmail cannot be read: callers must not treat that as "no reply".
 */
async function checkForReply(accessToken, threadId, senderEmail) {
  const oAuth2Client = new google.auth.OAuth2();
  oAuth2Client.setCredentials({ access_token: accessToken });
  const gmail = google.gmail({ version: 'v1', auth: oAuth2Client });

  const res = await gmail.users.threads.get({
    userId: 'me',
    id: threadId,
    format: 'metadata'
  }, GMAIL_TIMEOUT);

  const sender = (senderEmail || '').toLowerCase();

  return (res.data.messages || []).slice(1).some(msg => {
    const labels = msg.labelIds || [];
    if (labels.includes('SENT') || labels.includes('DRAFT')) return false;

    const headers = msg.payload?.headers || [];
    const getHeader = name => headers.find(h => h.name.toLowerCase() === name)?.value || '';

    const from = getHeader('from').toLowerCase();
    const fromAddress = (from.match(/<([^<>]+)>\s*$/)?.[1] || from).trim();
    if (!fromAddress || fromAddress === sender) return false;

    return !isAutomatedMessage(getHeader, fromAddress);
  });
}

module.exports = {
  getOAuthClient,
  refreshAccessToken,
  sendEmail,
  checkForReply
};
