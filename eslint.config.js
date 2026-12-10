import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import vue from 'eslint-plugin-vue';
import vueParser from 'vue-eslint-parser';

const codeFiles = ['**/*.js', '**/*.mjs', '**/*.ts'];
const disabledRules = {
  'no-unused-vars': 'off',
  '@typescript-eslint/no-unused-vars': 'off',
  'no-undef': 'off',
  'no-unused-expressions': 'off',
  '@typescript-eslint/no-unused-expressions': 'off',
  'no-extra-boolean-cast': 'off',
  '@typescript-eslint/no-explicit-any': 'off',
  '@typescript-eslint/no-empty-object-type': 'off',
  '@typescript-eslint/no-wrapper-object-types': 'off',
  '@typescript-eslint/ban-ts-comment': 'off'
};

// 只启用会捕获真实缺陷的规则，避免一次性重排整个历史代码库。
export default [
  { ignores: ['dist/**', 'node_modules/**', '.wrangler/**', 'frontend/src/components.d.ts', 'src/worker-env.d.ts'] },
  { files: codeFiles, ...js.configs.recommended },
  ...tseslint.configs.recommended.map(config => ({ ...config, files: ['**/*.ts'] })),
  {
    files: ['**/*.vue'],
    languageOptions: {
      parser: vueParser,
      parserOptions: { parser: tseslint.parser, ecmaVersion: 'latest', sourceType: 'module' }
    },
    plugins: { vue },
    rules: { 'vue/no-parsing-error': 'error' }
  },
  { rules: disabledRules }
];
