export default [
  {
    files: ['src/**/*.ts'],
    rules: {
      // The SDK is self-contained: it may not import anything outside this package.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@togohq/*', '../../*'],
              message:
                'The SDK must not import from outside its own package. The wire format is deliberately duplicated in src/envelope.ts; a contract test on the server keeps the two in sync.',
            },
          ],
        },
      ],
    },
  },
];
