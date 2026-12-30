// The same public path is used by the updater and the Help links.
exports.repository = (target) => {
  if (typeof target !== 'string' || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/[a-z0-9_][a-z0-9_.-]*$/i.test(target)) return
  if (target.toLowerCase() === 'open-arc/open-arc' || /\.git$/i.test(target)) return
  const [owner, repo] = target.split('/')
  return { owner, repo }
}
