<?php
declare(strict_types=1);

namespace TypedBench;

use PhpParser\Node;
use PHPStan\Analyser\Scope;
use PHPStan\Rules\Rule;
use PHPStan\Type\VerbosityLevel;

/**
 * Every call and property access with the receiver type the analyser infers.
 *
 * A rule rather than a collector: a collector's data is handed back only to a rule on
 * `CollectedDataNode`, and that rule is not invoked in this setup (checked with a marker file), while
 * a rule per node is invoked for every file. Rows are buffered and flushed in batches, so the cost is
 * the type inference, not the file writes.
 *
 * @implements Rule<Node\Expr>
 */
final class CallSitesRule implements Rule
{
    /** @var string */
    private $output;

    /** @var list<array{0:string,1:int,2:string,3:string,4:string,5:string}> */
    private static $buffer = [];

    public function __construct(string $output)
    {
        $this->output = $output;
    }

    public function getNodeType(): string
    {
        return Node\Expr::class;
    }

    /** @return list<\PHPStan\Rules\IdentifierRuleError> */
    public function processNode(Node $node, Scope $scope): array
    {
        $kind = null;
        $member = null;
        $receiver = null;
        if ($node instanceof Node\Expr\MethodCall || $node instanceof Node\Expr\NullsafeMethodCall) {
            $kind = 'method';
            $member = $node->name instanceof Node\Identifier ? $node->name->name : null;
            $receiver = $scope->getType($node->var);
        } elseif ($node instanceof Node\Expr\StaticCall) {
            $kind = 'static';
            $member = $node->name instanceof Node\Identifier ? $node->name->name : null;
            $receiver = $node->class instanceof Node\Name ? $scope->resolveTypeByName($node->class) : null;
        } elseif ($node instanceof Node\Expr\PropertyFetch) {
            $kind = 'property';
            $member = $node->name instanceof Node\Identifier ? $node->name->name : null;
            $receiver = $scope->getType($node->var);
        }
        if ($kind === null || $member === null || $receiver === null) return [];

        $declaring = '';
        if ($kind === 'method') {
            $method = $scope->getMethodReflection($receiver, $member);
            $declaring = $method !== null ? $method->getDeclaringClass()->getName() : '';
        } elseif ($kind === 'property') {
            $property = $scope->getPropertyReflection($receiver, $member);
            $declaring = $property !== null ? $property->getDeclaringClass()->getName() : '';
        }
        // Where the receiver's type comes from: a docblock is not a contract and may lie, while a
        // native signature and an inference from code (`new X`, `X::find()`, `instanceof`) are facts.
        $native = 'mixed';
        try {
            $native = $scope->getNativeType($node instanceof \PhpParser\Node\Expr\StaticCall ? $node->class : $node->var)->describe(VerbosityLevel::typeOnly());
        } catch (\Throwable $e) {
            $native = 'mixed';
        }
        $described = $receiver->describe(VerbosityLevel::typeOnly());
        $source = 'phpdoc';
        if ($native === $described) $source = 'native';
        elseif ($native !== 'mixed' && $native !== '') $source = 'inferred';
        self::$buffer[] = [$scope->getFile(), $node->getLine(), $kind, $member, $described, $declaring, $source];
        if (count(self::$buffer) >= 500) $this->flush();
        return [];
    }

    public function flush(): void
    {
        if (self::$buffer === []) return;
        $lines = '';
        foreach (self::$buffer as $row) $lines .= json_encode($row, JSON_UNESCAPED_SLASHES) . "\n";
        file_put_contents($this->output, $lines, FILE_APPEND);
        self::$buffer = [];
    }

    public function __destruct()
    {
        $this->flush();
    }
}
