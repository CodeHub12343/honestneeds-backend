/**
 * Refuses requests that try to smuggle database commands in where a plain
 * value belongs, such as ?status[$ne]=x or {"email": {"$gt": ""}}.
 */
const hasCommand = (value, depth = 0) => {
  if (!value || typeof value !== 'object') return false;
  if (depth > 20) return true;
  return Object.keys(value).some((key) => (!Array.isArray(value) && key.startsWith('$')) || hasCommand(value[key], depth + 1));
};

module.exports = (req, res, next) => {
  if (!hasCommand(req.query) && !hasCommand(req.body)) return next();
  return res.status(400).json({ success: false, error: 'BAD_INPUT', message: 'We couldn’t read that request. Check it and try again.' });
};
