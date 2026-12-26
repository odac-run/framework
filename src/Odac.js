module.exports = {
  /**
   * Sets up the global `Odac` that application code finds before the database is migrated.
   * Why: migration files run both at startup and under `odac migrate`. Sharing this step keeps
   * the helpers, the configuration and the encryption key identical in both.
   * @param {object} [options]
   * @param {boolean} [options.services=true] Open Storage and Ipc. Commands that run no
   *   application code turn it off, so they create no files and need no Redis.
   */
  prepare: async function ({services = true} = {}) {
    global.Odac = this.instance()
    global.Odac.Storage = require('./Storage.js')
    if (services) global.Odac.Storage.init()

    await global.Odac.Env.init()
    await global.Odac.Config.init()
    // Translation and language selection are synchronous; load the language files before the
    // first request.
    await require('./Lang.js').store.init(global.Odac.Config)

    global.Odac.Ipc = require('./Ipc.js')
    if (services) await global.Odac.Ipc.init()
  },

  init: async function () {
    await this.prepare()

    await global.Odac.Database.init()

    await global.Odac.Route.init()
    await global.Odac.Server.init()
    global.Odac.instance = this.instance
    global.__ = value => {
      return value
    }
  },

  instance(id, req, res) {
    let _odac = {}

    _odac.Config = require('./Config.js')
    _odac.Env = require('./Env.js')
    _odac.Mail = (...args) => new (require('./Mail.js'))(...args)
    _odac.Database = require('./Database.js')
    _odac.DB = _odac.Database
    _odac.Route = global.Odac?.Route ?? new (require('./Route.js'))()

    _odac._ipcSubs = []
    const ipcSingleton = require('./Ipc.js')

    const forgetSub = (channel, callback) => {
      const index = _odac._ipcSubs.findIndex(s => s.channel === channel && s.callback === callback)
      if (index > -1) _odac._ipcSubs.splice(index, 1)
    }

    _odac.Ipc = new Proxy(ipcSingleton, {
      get(target, prop) {
        if (prop === 'subscribe') {
          return async (channel, callback) => {
            const handle = await target.subscribe(channel, callback)
            _odac._ipcSubs.push({channel, callback})
            // Route the handle's unsubscribe back through this instance so that releasing a
            // subscription via the handle also drops it from the request-scoped cleanup list.
            return {
              ...handle,
              unsubscribe: () => _odac.Ipc.unsubscribe(channel, callback)
            }
          }
        }
        if (prop === 'unsubscribe') {
          return async (channel, callback) => {
            const res = await target.unsubscribe(channel, callback)
            forgetSub(channel, callback)
            return res
          }
        }
        if (prop === 'unsubscribeAll') {
          return async channel => {
            const res = await target.unsubscribeAll(channel)
            _odac._ipcSubs = _odac._ipcSubs.filter(s => s.channel !== channel)
            return res
          }
        }
        const value = target[prop]
        if (typeof value === 'function') return value.bind(target)
        return value
      },
      set(target, prop, value) {
        target[prop] = value
        return true
      }
    })

    _odac.Server = require('./Server.js')
    _odac.Storage = require('./Storage.js')
    _odac.Var = (...args) => new (require('./Var.js'))(...args)
    _odac.image = (src, options) => require('./View/Image.js').url(src, options)

    if (req) {
      _odac.setInterval = function (callback, delay, ...args) {
        const id = setInterval(callback, delay, ...args)
        if (!_odac._intervals) _odac._intervals = []
        _odac._intervals.push(id)
        return id
      }
      _odac.setTimeout = function (callback, delay, ...args) {
        const id = setTimeout(callback, delay, ...args)
        if (!_odac._timeouts) _odac._timeouts = []
        _odac._timeouts.push(id)
        return id
      }
      _odac.clearInterval = function (id) {
        const index = _odac._intervals?.indexOf(id) ?? -1
        if (index > -1) _odac._intervals.splice(index, 1)
        clearInterval(id)
      }
      _odac.clearTimeout = function (id) {
        const index = _odac._timeouts?.indexOf(id) ?? -1
        if (index > -1) _odac._timeouts.splice(index, 1)
        clearTimeout(id)
      }

      _odac._intervals = []
      _odac._timeouts = []

      if (typeof req === 'object') {
        _odac.Request = new (require('./Request.js'))(id, req, res, _odac)
        _odac.Auth = new (require('./Auth.js'))(_odac.Request, _odac)
        _odac.Token = new (require('./Token.js'))(_odac.Request)
      }
      _odac.Lang = new (require('./Lang.js'))(_odac)
      if (res) {
        _odac.View = new (require('./View.js'))(_odac)
      }
      _odac.cleanup = function () {
        for (const id of _odac._intervals) clearInterval(id)
        for (const id of _odac._timeouts) clearTimeout(id)
        if (_odac._ipcSubs) {
          for (const sub of _odac._ipcSubs) {
            ipcSingleton.unsubscribe(sub.channel, sub.callback).catch(console.error)
          }
        }
        _odac._intervals = []
        _odac._timeouts = []
        _odac._ipcSubs = []
      }

      _odac.__ = function (...args) {
        return _odac.Lang.get(...args)
      }
      // Context-aware variant: the same source text translates separately per context.
      _odac.__x = function (key, context, ...args) {
        return _odac.Lang.getx(key, context, ...args)
      }
      if (typeof req === 'object') {
        _odac.abort = function (code) {
          return _odac.Request.abort(code)
        }
        _odac.cookie = function (key, value, options) {
          return _odac.Request.cookie(key, value, options)
        }
        _odac.direct = function (url) {
          return _odac.Request.redirect(url)
        }
      }
      _odac.env = function (key, defaultValue) {
        return _odac.Env.get(key, defaultValue)
      }
      if (typeof req === 'object') {
        _odac.rawBody = function (encoding) {
          return _odac.Request.rawBody(encoding)
        }
        _odac.return = function (data) {
          return _odac.Request.end(data)
        }
        _odac.request = function (key, method) {
          return _odac.Request.request(key, method)
        }
        _odac.file = function (key) {
          return _odac.Request.file(key)
        }
        _odac.set = function (key, value) {
          return _odac.Request.set(key, value)
        }
        _odac.session = function (key, value) {
          return _odac.Request.session(key, value)
        }
        _odac.share = function (key, value) {
          return _odac.Request.share(key, value)
        }
        _odac.token = function (hash) {
          return hash ? _odac.Token.check(hash) : _odac.Token.generate()
        }
        _odac.validator = function () {
          return new (require('./Validator.js'))(_odac.Request, _odac)
        }
        _odac.write = function (value) {
          return _odac.Request.write(value)
        }
        _odac.cache = function (seconds) {
          return _odac.Request.cache(seconds)
        }
        _odac.stream = function (input) {
          _odac.Request.clearTimeout()
          return new (require('./Stream'))(_odac.Request.req, _odac.Request.res, input, _odac)
        }
      }

      if (global.Odac?.Route?.class) {
        _odac.App = {}
        for (const name in global.Odac.Route.class) {
          const Module = global.Odac.Route.class[name].module
          const instance = typeof Module === 'function' ? new Module(_odac) : Module

          if (_odac[name]) {
            _odac.App[name] = instance
          } else {
            _odac[name] = instance
          }
        }
      }
    }

    return _odac
  }
}
