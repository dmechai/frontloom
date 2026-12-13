export function publishTestBridge({state = {}, actions = {}, helpers = {}}) {
  const bridge = {};
  for (const [name, access] of Object.entries(state)) {
    Object.defineProperty(bridge, name, {
      enumerable: true,
      get: access.get,
      set: access.set,
    });
    Object.defineProperty(window, name, {
      configurable: true,
      get: access.get,
      set: access.set,
    });
  }
  Object.assign(bridge, actions, helpers);
  for (const [name, value] of Object.entries({...actions, ...helpers})) {
    Object.defineProperty(window, name, {configurable: true, writable: true, value});
  }
  Object.defineProperty(window, 'frontloomTestBridge', {
    configurable: true,
    value: bridge,
  });
  return bridge;
}
