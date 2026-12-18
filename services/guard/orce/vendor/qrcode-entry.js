// SPDX-License-Identifier: Apache-2.0
// What the login page uses of the qrcode package: an SVG string from a text.
// Only the encoder and the SVG renderer, no PNG or command line code.
const { create } = require('qrcode/lib/core/qrcode');
const { render } = require('qrcode/lib/renderer/svg-tag');

module.exports = { toString: async (text, opts) => render(create(text, opts), opts) };
