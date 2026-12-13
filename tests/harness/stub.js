'use strict';
/**
 * stub(target, 'Service') wraps a fake so that calling any method the fake does
 * not implement throws Error('Fake <Service>.<method> not implemented').
 * enumOf('Charts.ChartType', [...]) builds an enum whose values are their names;
 * reading an unknown member throws the same way (typos fail loudly).
 */
const PASSTHRU = new Set([
  'then', 'toJSON', 'constructor', 'inspect', 'asymmetricMatch', 'nodeType', '$$typeof',
  'toString', 'valueOf', 'toLocaleString', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable',
]);

function makeStubber(makeError) {
  function stub(target, service) {
    return new Proxy(target, {
      get(t, prop, recv) {
        if (typeof prop === 'symbol' || prop in t || PASSTHRU.has(prop) || prop[0] === '_' || prop[0] === '$') {
          return Reflect.get(t, prop, recv);
        }
        return function notImplemented() {
          throw makeError('Fake ' + service + '.' + prop + ' not implemented');
        };
      },
    });
  }

  function enumOf(name, keys) {
    const o = {};
    for (const k of keys) o[k] = k;
    o.toString = function () { return name; };
    return new Proxy(Object.freeze(o), {
      get(t, prop, recv) {
        if (typeof prop === 'symbol' || prop in t || PASSTHRU.has(prop)) return Reflect.get(t, prop, recv);
        throw makeError('Fake ' + name + '.' + prop + ' not implemented');
      },
    });
  }

  return { stub, enumOf };
}

module.exports = { makeStubber };
