// The edge function is linted on its own (the root config ignores edge/): Fastly Compute runtime, not a browser.
module.exports = {
  root: true,
  extends: 'airbnb-base',
  env: { es2022: true, serviceworker: true },
  parserOptions: { ecmaVersion: 2022, sourceType: 'module' },
  rules: {
    'import/extensions': ['error', { js: 'always' }],
    // fastly:* modules are provided by the Compute runtime, not node_modules.
    'import/no-unresolved': ['error', { ignore: ['^fastly:'] }],
    // Declare functions, classes and variables before they're used (read top-down).
    'no-use-before-define': ['error', { functions: true, classes: true, variables: true }],
    'no-console': 'off',
    // Fastly Compute's entry point is the global addEventListener('fetch', …).
    'no-restricted-globals': 'off',
    // for…of runs natively in Compute (no transpiling); airbnb bans it for browser bundles only.
    'no-restricted-syntax': ['error', 'ForInStatement', 'LabeledStatement', 'WithStatement'],
    'max-len': ['error', {
      code: 120, ignoreUrls: true, ignoreStrings: true, ignoreTemplateLiterals: true, ignoreRegExpLiterals: true,
    }],
    'max-classes-per-file': 'off',
    'import/prefer-default-export': 'off',
  },
  overrides: [
    {
      files: ['scripts/**/*.js', 'test/**/*.js'],
      env: { node: true, serviceworker: false },
    },
  ],
};
