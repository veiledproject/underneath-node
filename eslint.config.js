// Lint for the package's TypeScript: typescript-eslint's strictest type-aware
// rules, TSDoc on every export, and the rules that are this package's own.

import js from '@eslint/js';
import jsdoc from 'eslint-plugin-jsdoc';
import tseslint from 'typescript-eslint';

// Node's own networking reaches the network around Underneath, so the
// package's source may name these modules for their types alone, in every
// spelling, and may not load them by a dynamic import.
const modules = ['net', 'dgram', 'dns', 'dns/promises'];
const networking = [...modules, ...modules.map((name) => `node:${name}`)].map((name) => ({
  name,
  allowTypeImports: true,
  message: 'Node’s own networking goes around Underneath: import its types only.',
}));
const dynamicNetworking = {
  // A selector's pattern cannot hold a slash, which `.` stands for here.
  selector: 'ImportExpression[source.value=/^(node:)?(net|dgram|dns|dns.promises)$/]',
  message: 'Node’s own networking goes around Underneath: do not load it.',
};

export default tseslint.config(
  // Hidden folders hold scratch work, such as the doctests' examples.
  { ignores: ['dist/', 'native/target/', 'npm/', 'coverage/', 'node_modules/', '.*/'] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: { jsdoc },
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', { paths: networking }],
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      // The overloads follow the signatures Node.js documents for its own
      // modules, one per form, so code and types read as Node's do.
      '@typescript-eslint/unified-signatures': 'off',
      // A parameter that Node's signature has and this package ignores, such
      // as setNoDelay's, is named with a leading underscore.
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
      // A top-level await keeps CommonJS from requiring the package.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'Program > :matches(ExpressionStatement, VariableDeclaration, ExportNamedDeclaration) AwaitExpression:not(:function AwaitExpression)',
          message: 'No top-level await: it keeps CommonJS from requiring the package.',
        },
        dynamicNetworking,
      ],
    },
  },
  {
    files: ['src/**/*.ts'],
    rules: {
      'jsdoc/require-jsdoc': [
        'error',
        {
          publicOnly: true,
          require: { FunctionDeclaration: true, ClassDeclaration: true, MethodDefinition: true },
          contexts: [
            'TSInterfaceDeclaration',
            'TSTypeAliasDeclaration',
            'ExportNamedDeclaration > VariableDeclaration',
          ],
        },
      ],
    },
  },
  {
    files: ['test/**/*.ts', 'scripts/**/*.ts', 'ci/**/*.ts', 'examples/**/*.ts', 'proof/**/*.ts'],
    rules: {
      // Tests, scripts and the proof may connect where they need it, and use
      // Node's test runner's promises without awaiting describe(). They are
      // never required by CommonJS, so they may await at the top level.
      '@typescript-eslint/no-restricted-imports': 'off',
      'no-restricted-syntax': 'off',
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            { from: 'package', name: ['describe', 'it', 'test'], package: 'node:test' },
          ],
        },
      ],
    },
  },
  {
    // The type tests and the examples use the built package by its name, so
    // they have projects of their own, checked after the build.
    files: [
      'test/types.ts',
      'test/types-migration.ts',
      'test/types-dom.ts',
      'test/binding-types.ts',
      'test/binding-sinks.d.ts',
      'examples/*.ts',
    ],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: [
          './test/tsconfig.types.json',
          './test/tsconfig.binding.json',
          './test/tsconfig.dom.json',
          './examples/tsconfig.json',
        ],
      },
    },
    rules: {
      // Values here exist for their types, an annotation is an assertion, and
      // misuse is the point.
      '@typescript-eslint/no-unnecessary-type-annotations': 'off',
      '@typescript-eslint/no-base-to-string': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-meaningless-void-operator': 'off',
      '@typescript-eslint/no-unnecessary-type-parameters': 'off',
      '@typescript-eslint/no-unsafe-class-instance-assignment': 'off',
    },
  },
  {
    // The proof's programs use the package as npm installs it, so they are
    // checked against the built declarations, as the type tests are.
    files: ['proof/programs/*.ts'],
    languageOptions: {
      parserOptions: { projectService: false, project: './proof/programs/tsconfig.json' },
    },
  },
  {
    files: ['eslint.config.js'],
    ...tseslint.configs.disableTypeChecked,
  },
);
