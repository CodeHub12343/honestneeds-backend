/**
 * The same log as winstonLogger, under the names older files import. It used to
 * keep files of its own that were never deleted and held full email addresses.
 */
const winstonLogger = require('./winstonLogger');

module.exports = { logger: winstonLogger, winstonLogger };
