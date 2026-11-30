/**
 * Global Jest setup for CI reliability
 * Initializes resource tracking and test environment
 */

const ResourceManager = require('./ResourceManager');

module.exports = async () => {
  // Do NOT call ResourceManager.initialize() here. globalSetup runs in
  // Jest's main process, not in the test workers, so wrapping setTimeout
  // here never tracked a test timer. It unref()'d Jest's own timers
  // instead - including globalTeardown's final sleep - so the process ran
  // out of work and exited with code 0 before Jest could report failures:
  // `npm test` (and every CI test job) passed even with failing tests.
  
  // Set up process event handlers for cleanup
  process.on('exit', () => {
    ResourceManager.forceCleanupAll();
  });
  
  // An interrupted run is not a successful one (conventional 128 + signal)
  process.on('SIGINT', () => {
    ResourceManager.forceCleanupAll();
    process.exit(130);
  });
  
  process.on('SIGTERM', () => {
    ResourceManager.forceCleanupAll();
    process.exit(143);
  });
  
  // Handle unhandled promise rejections
  process.on('unhandledRejection', (reason, promise) => {
    console.error('Unhandled Rejection at:', promise, 'reason:', reason);
    ResourceManager.forceCleanupAll();
  });
  
  // Handle uncaught exceptions
  process.on('uncaughtException', (error) => {
    console.error('Uncaught Exception:', error);
    ResourceManager.forceCleanupAll();
    process.exit(1);
  });
  
  console.log('Global test setup completed with resource tracking');
};