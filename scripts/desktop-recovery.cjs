'use strict';

const { check, repair } = require('../src/desktop-recovery');

function run(args) {
  if (args.length === 1 && args[0] === 'check') {
    console.log(JSON.stringify(check()));
    return;
  }
  if ((args.length === 5 || (args.length === 6 && args[5] === '--wanted'))
      && args[0] === 'check' && args[1] === '--confirmed'
      && ['whale', 'metrics', 'both'].includes(args[2]) && args[3] === '--target') {
    console.log(JSON.stringify(check(args[2] === 'both' ? 'all' : args[2], args[4], args[5] === '--wanted')));
    return;
  }
  const [action, selection, option, target, ...modes] = args;
  if (action !== 'repair' || !['whale', 'metrics', 'both'].includes(selection)
      || option !== '--target' || !/^[a-f0-9]{64}$/.test(target)
      || modes.some(mode => !['--wanted', '--elevated'].includes(mode)) || new Set(modes).size !== modes.length) {
    throw new Error('Expected check or repair whale|metrics|both --target <id> [--wanted] [--elevated]');
  }
  repair(selection === 'both' ? 'all' : selection, {
    target, wanted: modes.includes('--wanted'), elevated: modes.includes('--elevated'),
  });
}

try {
  run(process.argv.slice(2));
} catch (e) {
  if (e.code === 'KIMI_RUNNING') process.exitCode = 2;
  else if (['EPERM', 'EACCES'].includes(e.code)) process.exitCode = 3;
  else process.exitCode = 1;
}
