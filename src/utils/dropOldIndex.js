const mongoose = require('mongoose');

/**
 * Removes a database rule (index) that an earlier version of a model created.
 * Taking an index out of the code doesn't take it out of databases that already have it.
 * Waits for the connection, because models load before the database is ready.
 */
module.exports = function dropOldIndex(Model, name) {
  const drop = () =>
    Model.collection.dropIndex(name).catch((error) => {
      // 27: it was already gone. 26: the collection doesn't exist yet.
      if (![26, 27].includes(error.code)) console.error(`Could not remove the old index ${name}:`, error.message);
    });
  if (mongoose.connection.readyState === 1) drop();
  else mongoose.connection.once('connected', drop);
};
