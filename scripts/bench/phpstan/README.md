# B: PHPStan as a typed resolver

`CallSitesRule` writes every method/static/property site with the receiver type the analyser infers
(`PHPStan\Type\VerbosityLevel::typeOnly`) and the declaring class of the member. It is a rule, not a
collector: a collector's data is handed back only to a rule on `CollectedDataNode`, and that rule was
never invoked in this setup (checked with a marker file).

The classes must be autoloadable by PHPStan itself, so the scratch `composer.json` needs
`"autoload": {"psr-4": {"TypedBench\\": "collector/"}}` next to `phpstan/phpstan`.

```bash
# ALB is mounted read-only; tools, cache and output live outside it
docker run --rm -v /home/dm/work/ALB:/home/dm/work/ALB:ro -v $TOOLS:/tools -w /tools php:7.4-cli \
  php /tools/vendor/bin/phpstan analyse -c /tools/phpstan-collect.neon \
  --autoload-file=/home/dm/work/ALB/vendor/autoload.php --memory-limit=4G --no-progress \
  --error-format=json /home/dm/work/ALB/common/models
```

PHP 7.4 is the runtime (no constructor property promotion in the rule — that was the first error).
