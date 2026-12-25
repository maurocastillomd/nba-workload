// What /verify runs in this repo. The runner is verify.mjs.
export default {
  // pytest is not in requirements.txt, so it is installed here.
  setup: [{ missing: '.venv', listedIn: ['requirements.txt'], run: 'python3 -m venv .venv && .venv/bin/pip install -q -r requirements.txt pytest' }],
  checks: [{ name: 'tests', run: '.venv/bin/python -m pytest -q' }],
  app: {
    run: '.venv/bin/streamlit run app.py --server.port {port} --server.address 127.0.0.1 --server.headless true --browser.gatherUsageStats false',
    ready: '/_stcore/health',
    pages: ['/'],
    shows: '[data-testid="stMain"] h1, [data-testid="stMain"] h2',
    seconds: 60,
    busy: '[data-testid="stStatusWidget"]',
    settle: 1500,
    savesInBrowser: false,
    tapPages: 1,
    broken: /Traceback|Exception:|KeyError|ValueError/,
    // Streamlit's own web page logs these. They are not from this app.
    ignore: [/webhooks\.fivetran|status of 404|no-such-page|host-config|ResizeObserver/],
  },
};
