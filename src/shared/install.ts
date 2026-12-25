/** Where the project lives. */
export const REPO = 'AymanSheikAli/officemates'
export const REPO_URL = `https://github.com/${REPO}`

/** The package of the newest release. Officemates is not on the npm registry, so installs name the file. */
export const PACKAGE_URL = `${REPO_URL}/releases/latest/download/officemates.tgz`
export const INSTALL_COMMAND = `npm install -g ${PACKAGE_URL}`
