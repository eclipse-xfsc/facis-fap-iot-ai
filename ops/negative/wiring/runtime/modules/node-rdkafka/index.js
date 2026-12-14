// SPDX-License-Identifier: Apache-2.0
'use strict';
// Wiring-test stub of node-rdkafka (the chart builds the real one): there is no
// Kafka, so a client cannot be created, as with a broker that is unreachable.
const unavailable = () => { throw new Error('wiring stub: no Kafka'); };
module.exports = {
    AdminClient: { create: unavailable },
    Producer: function Producer() { unavailable(); },
    HighLevelProducer: function HighLevelProducer() { unavailable(); },
    KafkaConsumer: function KafkaConsumer() { unavailable(); }
};
