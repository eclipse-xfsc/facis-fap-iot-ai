// SPDX-License-Identifier: Apache-2.0
'use strict';
// A test CA and one server certificate for the HTTPS stubs (the status lists and
// the did:web documents must be https), made per run with the openssl CLI. The
// container trusts the CA through NODE_EXTRA_CA_CERTS.
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

function testTls(dir, names) {
    const f = (n) => path.join(dir, n);
    const ossl = (args) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
    ossl(['req', '-x509', ...ec, '-keyout', f('ca.key'), '-out', f('ca.pem'), '-days', '2', '-subj', '/CN=negative suite wiring test CA',
        '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
    ossl(['req', ...ec, '-keyout', f('server.key'), '-out', f('server.csr'), '-subj', '/CN=' + names[0]]);
    fs.writeFileSync(f('server.ext'), 'subjectAltName=' + names.map((n) => 'DNS:' + n).join(',') +
        '\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n');
    ossl(['x509', '-req', '-in', f('server.csr'), '-CA', f('ca.pem'), '-CAkey', f('ca.key'), '-CAcreateserial',
        '-out', f('server.pem'), '-days', '2', '-extfile', f('server.ext')]);
    fs.chmodSync(f('ca.pem'), 0o644);   // mounted into the container, read by its user
    return { caFile: f('ca.pem'), ca: fs.readFileSync(f('ca.pem')), key: fs.readFileSync(f('server.key')), cert: fs.readFileSync(f('server.pem')) };
}

module.exports = { testTls };
