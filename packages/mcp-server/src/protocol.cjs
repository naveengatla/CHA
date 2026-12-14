'use strict';

function readMessages(input, onMessage) {
  let buffer = '';
  input.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      let message;
      try {
        message = JSON.parse(trimmed);
      } catch (e) {
        continue;
      }
      onMessage(message);
    }
  });
}

function writeMessage(output, message) {
  output.write(JSON.stringify(message) + '\n');
}

module.exports = { readMessages, writeMessage };
