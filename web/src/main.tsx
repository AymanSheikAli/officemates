import { render } from 'preact'
import { App } from './app/App'
import { Controller } from './app/controller'
import { installDebugHooks } from './app/debug'
import { readParams } from './app/params'
import './styles/index.css'

const params = readParams(location.search)
// The simulated hub stays out of the page unless the address asks for it.
const feed = params.fixture ? await import('./dev/feed') : null
const ctl = new Controller(params, feed ? (store) => new feed.FixtureFeed(store, params) : undefined)
installDebugHooks(ctl)
render(<App ctl={ctl} />, document.getElementById('app') as HTMLElement)
ctl.start()
