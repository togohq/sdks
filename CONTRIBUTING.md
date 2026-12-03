# Contributing

Thank you for looking. Bug reports, questions and pull requests are all welcome.

## How this repository works

This repository is published from Togo's own source, one commit per release. That changes one
thing about a pull request: **we never merge it here.**

1. **Open an issue or a pull request.** We read every one within a week.
2. **We review it here, in public**, like any other project. GitHub Actions runs each package's
   build and tests on it.
3. **When we accept it**, we apply your commits to our source — your name and email stay on them as
   the author — and run the checks that need the server side, such as the tests that hold the event
   format to what the server accepts.
4. **We close the pull request** with a note saying which release it ships in. That release's
   commit here credits you as a co-author.

We may decline a change, including a good one, with the reason — most often because it needs a
server change a pull request here cannot include, or because it adds a runtime dependency or bytes
to the browser SDK's size budget.

## Before you open a pull request

- **Run the package's tests**, as CI will:

  ```bash
  cd browser && npm ci && npm run build && npm test
  cd node && npm ci && npm run build && npm test
  cd dotnet && dotnet test
  ```

  `npm test` also checks the bundle size and installs the packed package into an empty project.

- **No runtime dependencies.** Each package ships with none, and a pull request that adds one is
  declined.
- **A change to what an SDK sends** changes the expected batches in `scenarios/expected/`. Say why
  in the pull request; those files are the contract every SDK is held to.
- **Sign off your commits** (`git commit -s`), certifying the
  [Developer Certificate of Origin](https://developercertificate.org/): that you wrote the change or
  otherwise have the right to submit it under this repository's license. A check on every pull
  request asks for it.

## License

By contributing, you agree that your contribution is licensed under the
[Apache License 2.0](LICENSE), as section 5 of that license already provides.
