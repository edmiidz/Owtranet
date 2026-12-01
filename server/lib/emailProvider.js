const EMAIL_PROVIDERS = ['self_hosted', 'microsoft_365', 'google_workspace'];
const DEFAULT_EMAIL_PROVIDER = EMAIL_PROVIDERS.includes(process.env.DEFAULT_EMAIL_PROVIDER)
  ? process.env.DEFAULT_EMAIL_PROVIDER
  : 'self_hosted';

const isSelfHostedProvider = (provider) => (provider || DEFAULT_EMAIL_PROVIDER) === 'self_hosted';

module.exports = { EMAIL_PROVIDERS, DEFAULT_EMAIL_PROVIDER, isSelfHostedProvider };
