// Points the download buttons at the latest release's .dmg files and shows its
// version. Without JavaScript (or if GitHub can't be reached) the buttons open
// the Releases page instead, which always lists the latest download.
(function () {
  const REPO = 'keatalay/ListeningDiary';
  fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' } })
    .then(r => (r.ok ? r.json() : Promise.reject(r.status)))
    .then(rel => {
      const dmg = arch => (rel.assets || []).find(a => a.name.endsWith(`-${arch}.dmg`));
      for (const el of document.querySelectorAll('[data-dmg]')) {
        const a = dmg(el.dataset.dmg);
        if (a) el.href = a.browser_download_url;
      }
      for (const el of document.querySelectorAll('[data-version]')) el.textContent = rel.tag_name.replace(/^v/, 'Version ');
    })
    .catch(() => { /* keep the Releases page links */ });
})();
