// SPDX-License-Identifier: Apache-2.0
'use strict';
// Wiring-test stand-ins for the two node types of node-red-contrib-rdkafka the
// connector's flows use ("kafka-broker", "rdkafka out"). Nothing is sent
// anywhere: each message an "rdkafka out" node gets is written to the log as
// one line, NEGSUITE_KAFKA_PUBLISH {...}, so a test can check that a refused
// request published nothing.
module.exports = function (RED) {
    function KafkaBroker(n) {
        RED.nodes.createNode(this, n);
        this.broker = n.broker;
    }
    RED.nodes.registerType('kafka-broker', KafkaBroker);

    function RdkafkaOut(n) {
        RED.nodes.createNode(this, n);
        const node = this;
        node.on('input', (msg, send, done) => {
            const topic = msg.topic || n.topic || '';
            console.log('NEGSUITE_KAFKA_PUBLISH ' + JSON.stringify({ node: node.id, topic, bytes: Buffer.byteLength(JSON.stringify(msg.payload) || '') }));
            done();
        });
    }
    RED.nodes.registerType('rdkafka out', RdkafkaOut);
};
