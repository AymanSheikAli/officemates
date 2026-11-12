import { render } from 'preact'
import './styles/app.css'
import { App } from './app/App'
import { Controller, readParams } from './app/controller'
import { installDebugHooks } from './app/debug'

const params = readParams(location.search)
const ctl = new Controller(params)
document.documentElement.dataset.theme = ctl.ui.get().theme
installDebugHooks(ctl)
const root = document.getElementById('app')
if (root) render(<App ctl={ctl} />, root)
void ctl.boot()
