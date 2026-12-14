// SPDX-License-Identifier: Apache-2.0
'use strict';
// Wiring-test stub of the PostgreSQL client (the chart installs pg): there is
// no database, so every connection is refused, as with a database that is down.
// The connector's state flow then retries its restore, and its persist calls fail.
const refused = () => Object.assign(new Error('connect ECONNREFUSED (wiring stub: no database)'), { code: 'ECONNREFUSED' });
class Client {
    async connect() { throw refused(); }
    async query() { throw refused(); }
    async end() {}
}
class Pool extends Client {}
module.exports = { Client, Pool };
