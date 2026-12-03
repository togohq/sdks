export default [
  {
    files: ['src/**/*.ts'],
    rules: {
      // The SDK depends on nothing outside the SDK packages. It may share
      // source with the browser SDK — both move together — and nothing else.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@togohq/*', '../../../*'],
              message:
                'The SDK must not import from outside the SDK packages. Shared SDK code comes from ../../browser/src, which holds the wire format.',
            },
          ],
        },
      ],
    },
  },
];
