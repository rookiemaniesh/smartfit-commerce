// Flat ESLint config: typescript-eslint recommended rules with Prettier
// conflicts disabled (formatting is Prettier's job, correctness is ESLint's).
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    rules: {
      // Allow intentionally-unused args when prefixed with _, the common
      // Express signature pattern (e.g. error middleware needs 4 args).
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  { ignores: ['dist/', 'node_modules/', 'migrations/'] },
);
