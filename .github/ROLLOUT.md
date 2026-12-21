# GitHub rollout

The pull request workflow runs TypeScript and the service suite on macOS with
Node 22. It uses the same native helper and dependency setup as release
acceptance. The workflow has read-only repository permissions and uses no signing
secrets.

1. After the owner approves sharing the branch, open a pull request against
   `main` and confirm that **Typecheck and service tests** passes in GitHub Actions.
2. With separate owner approval, configure a ruleset for `main` requiring a pull
   request and the observed **Typecheck and service tests** check. Use GitHub
   Actions as the expected check source if GitHub offers that selection. Review
   the proposed bypass policy and confirm the bootstrap pull request can satisfy
   the rule before enforcing it.
3. After merge approval, verify the check on `main` and on a subsequent pull
   request. Cross-platform desktop and installer acceptance continues through the
   existing release workflows. Release tags and publication require separate
   owner approval.
