#!/usr/bin/env node
'use strict';

const { startServer } = require('../src/server.cjs');

startServer(process.stdin, process.stdout, require('@cha/core'));
process.stdin.resume();
