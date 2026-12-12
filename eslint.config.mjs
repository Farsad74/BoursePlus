import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', 'static/**/*'],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
