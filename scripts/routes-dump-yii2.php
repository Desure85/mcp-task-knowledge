<?php
/**
 * Route table for the code index: Yii2 has no `route:list`, so the rules are read from the app configs
 * that hold them and mapped to the controller action class a reader would open.
 *
 * usage (inside the app's php container):
 *   php <repo>/scripts/routes-dump-yii2.php > <repo>/.codegraph/routes.json
 * then point the project at it: project_update {codegraph: {path: "<repo>/.codegraph/codegraph.db",
 * routes: "<repo>/.codegraph/routes.json"}}. `code_path {from:"route: POST /billing/checkout"}` reads it.
 */
define('YII_DEBUG', false);
define('YII_ENV', 'prod');
$root = __DIR__;
require $root . '/vendor/autoload.php';
require $root . '/vendor/yiisoft/yii2/Yii.php';
foreach (['common', 'frontend', 'backend', 'api', 'console'] as $alias) {
    Yii::setAlias('@' . $alias, $root . '/' . $alias);
}

function camel(string $value): string
{
    return str_replace(' ', '', ucwords(str_replace(['-', '_'], ' ', $value)));
}

/** `billing/default/checkout` → `api\modules\billing\controllers::DefaultController::actionCheckout`. */
function resolveHandler(string $route, string $ns): ?string
{
    $parts = array_values(array_filter(explode('/', trim($route, '/')), 'strlen'));
    if (count($parts) < 2) {
        return null;
    }
    $action = array_pop($parts);
    $controller = array_pop($parts);
    $class = camel($controller) . 'Controller';
    $prefix = $parts ? $ns . '\\modules\\' . implode('\\', $parts) . '\\controllers' : $ns . '\\controllers';
    return $prefix . '::' . $class . '::action' . camel($action);
}

$apps = ['api' => 'api', 'frontend' => 'app', 'backend' => 'backend'];
$out = ['generatedAt' => date('c'), 'apps' => [], 'routes' => [], 'dynamic' => 0, 'errors' => []];
foreach ($apps as $dir => $ns) {
    $cfgPath = $root . '/' . $dir . '/config/main.php';
    if (!is_file($cfgPath)) {
        continue;
    }
    try {
        $cfg = require $cfgPath;
    } catch (Throwable $e) {
        $out['errors'][] = $dir . ': ' . $e->getMessage();
        continue;
    }
    $rules = $cfg['components']['urlManager']['rules'] ?? [];
    $out['apps'][$dir] = count($rules);
    foreach ($rules as $pattern => $route) {
        if (is_int($pattern)) {
            continue; // a class-based rule; its pattern is built at runtime
        }
        $method = '';
        $path = $pattern;
        if (preg_match('/^([A-Z]+)\s+(.+)$/', (string) $pattern, $m)) {
            $method = $m[1];
            $path = $m[2];
        }
        if (!is_string($route)) {
            continue;
        }
        $dynamic = strpos($path, '<') !== false || strpos($route, '<') !== false;
        if ($dynamic) {
            $out['dynamic']++;
            continue;
        }
        $handler = resolveHandler($route, $ns);
        if (!$handler) {
            continue;
        }
        $out['routes'][] = ['app' => $dir, 'method' => $method, 'path' => $path, 'route' => $route, 'handler' => $handler];
    }
}
echo json_encode($out, JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT), "\n";
