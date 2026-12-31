# Roadmap

The goal: anyone can find out which work an AI agent does well in their own repository, then let it do that work within limits they can see and change.

This is a direction, not a promise, and there are no dates. To suggest something, open an issue.

## Now: make the results trustworthy

- Run the GitLab factory on the real GitLab. So far it has only run with stand-ins.
- Try the trial on more projects, larger changes and features, not only small fixes.
- Check the cut-offs behind "Could run alone" and "Needs review". They are a starting point, not a finding.

## Next: work for more projects

- Better first guesses for more languages in `trial init`.
- Reports that are easier to compare and to use in other tools.
- Tested examples for agents other than Claude Code in trials.
- A factory for Azure DevOps, then other platforms.

## Later: let the factory learn

- Let the factory use agents other than Claude Code.
- Compare what the factory produced with what people merged, and suggest new limits from that.
- Repeat a trial when the model or its version changes, and show what became better or worse.

## Not planned

- Merging without a person.
- A hosted service, or sending data about your project anywhere.
