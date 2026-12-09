// Runtime uses the installed Google Chrome (wppconnect `useChrome: true`), so the
// bundled browser download is unnecessary and fails on machines with a partial
// ~/.cache/puppeteer. Skipping it keeps `npm ci` reproducible.
module.exports = {
  skipDownload: true,
};
