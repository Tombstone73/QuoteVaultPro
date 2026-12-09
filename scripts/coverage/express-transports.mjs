import { METHODS } from 'node:http';
// Express 4 route stacks; do not infer paths from handler names.
export function expressTransports(app) {
  const paths = [], unresolved = [];
  function collect(stack, prefix = '') {
    for (const layer of stack) {
      if (layer.route) {
        const methods = METHODS.every(m => layer.route.methods[m.toLowerCase()]) ? ['_all'] : Object.keys(layer.route.methods);
        for (const method of methods) for (const p of [layer.route.path].flat()) {
          paths.push(`${method === '_all' ? 'ALL' : method.toUpperCase()} ${prefix}${prefix && p === '/' ? '' : p}`);
        }
      } else if (layer.handle.stack) {
        const re = layer.regexp.source;
        const literal = re.replace(/^\^/, '').replace(/\\\/\?(?:\(\?=\\\/\|\$\))?$/, '').replaceAll('\\/', '/');
        if (layer.regexp.fast_slash) collect(layer.handle.stack, prefix);
        else if (/^\/[a-zA-Z0-9/_-]+$/.test(literal)) collect(layer.handle.stack, prefix + literal);
        else { unresolved.push(`runtime router prefix: ${re}`); collect(layer.handle.stack, `${prefix}?${re}`); }
      }
    }
  }
  collect(app._router.stack);
  return {paths,unresolved};
}
