import baseConfig from './jest.config.js';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for focused count tests.');
const target = new URL(url);
if (!['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) ||
    !/(?:^|[-_])test(?:$|[-_])/.test(target.pathname.slice(1))) {
  throw new Error('Focused count tests require an isolated loopback test database.');
}

export default {
  ...baseConfig,
  setupFilesAfterEnv: [],
  testMatch: ['**/proofingBadgeCount.postgres.integration.ts'],
  moduleNameMapper: {
    '^@neondatabase/serverless$': '<rootDir>/server/tests/helpers/localPostgresDriver.mjs',
    '^drizzle-orm/neon-serverless$': 'drizzle-orm/node-postgres',
    ...baseConfig.moduleNameMapper,
  },
};
