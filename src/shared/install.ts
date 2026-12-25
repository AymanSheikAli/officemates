/** Where the project lives. */
export const REPO = 'AymanSheikAli/officemates'
export const REPO_URL = `https://github.com/${REPO}`

/** The package of the newest release. Officemates is not on the npm registry, so installs name the file. */
export const PACKAGE_URL = `${REPO_URL}/releases/latest/download/officemates.tgz`
/** npm 12 takes a package from an address only when it is told to. Older versions ignore the option. */
export const INSTALL_COMMAND = `npm install -g --allow-remote=all ${PACKAGE_URL}`
