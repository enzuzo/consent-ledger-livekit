// Makes livekit-server-sdk unresolvable, as for an application that has not installed the optional peer.
import { register } from 'node:module';

register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier === 'livekit-server-sdk' || specifier.startsWith('@livekit/')) {
    const error = new Error('Cannot find package ' + specifier + ' (blocked by the test)');
    error.code = 'ERR_MODULE_NOT_FOUND';
    throw error;
  }
  return next(specifier, context);
}`));
