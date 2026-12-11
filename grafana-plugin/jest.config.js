// force timezone to UTC to allow tests to work regardless of local timezone
// generally used by snapshots, but can affect specific tests
process.env.TZ = 'UTC';

const base = require('./.config/jest.config');

module.exports = {
  ...base,
  // The shared city core lives in ../src.
  rootDir: __dirname,
  roots: ['<rootDir>/src'],
  // react-dom's scheduler leaves a handle open in jsdom, so jest would otherwise never exit.
  forceExit: true,
  moduleNameMapper: { ...base.moduleNameMapper, '^@city/(.*)$': '<rootDir>/../src/$1' },
};
