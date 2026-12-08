// KeepFlow public site configuration.
// Fill these values only when you have confirmed IDs/tokens.
// Do not commit secrets. Analytics should respect user consent where required.

window.KEEPFLOW_CONFIG = {
  siteUrl: 'https://keepflow.in',
  googleSiteVerification: '', // e.g. "abc123..." from Google Search Console HTML tag verification
  ga4MeasurementId: 'G-11DHLHNSE7', // discovered in published GTM-W465H4F7; must be configured in the active GTM container
  gtmId: 'GTM-W465H4F7', // Google Tag Manager container installed in site pages
  downloads: {
    macos: '',      // e.g. 'https://github.com/.../releases/...dmg'
    windows: '',    // e.g. 'https://github.com/.../releases/...exe'
    linux: '',      // e.g. 'https://github.com/.../releases/...tar.gz'
    telegram: ''    // e.g. 'https://t.me/...'
  }
};
