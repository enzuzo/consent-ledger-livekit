// Makes every database driver unresolvable, as for an application that installed only drizzle-orm and
// the one driver it chose: the Drizzle entry point must not load any driver itself.
import { register } from 'node:module';

register('data:text/javascript,' + encodeURIComponent(`
const blocked = ['better-sqlite3', '@libsql/client'];
export async function resolve(specifier, context, next) {
  if (blocked.includes(specifier)) {
    const error = new Error('Cannot find package ' + specifier + ' (blocked by the test)');
    error.code = 'ERR_MODULE_NOT_FOUND';
    throw error;
  }
  return next(specifier, context);
}`));
