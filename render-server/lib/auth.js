const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET is not set. Refusing to start: login tokens could be forged without it.');
}

function signToken(user) {
  return jwt.sign(
    { id: user.id, email: user.email, name: user.name, avatar: user.avatar },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

/** The signed-in user from the Bearer header or the stroke_token cookie, or null. */
function getUser(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (req.headers.cookie || '').split('; ').find(c => c.startsWith('stroke_token='))?.split('=')[1];
  if (!token) return null;

  try {
    const user = jwt.verify(token, JWT_SECRET);
    return user && user.id ? user : null;
  } catch (err) {
    return null;
  }
}

function requireAuth(req, res, next) {
  req.user = getUser(req);
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  next();
}

/**
 * Queue endpoints accept the CRON_SECRET (Apps Script) or a signed-in user (dashboard).
 * They stay open while CRON_SECRET is unset, because requiring it before Apps Script
 * sends it would silently stop all scheduled emails.
 */
function requireCron(req, res, next) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization === `Bearer ${secret}` || getUser(req)) return next();
  res.status(401).send('Unauthorized');
}

module.exports = { signToken, requireAuth, requireCron };
