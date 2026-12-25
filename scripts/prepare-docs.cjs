const { copyFileSync, mkdirSync } = require('node:fs');

mkdirSync('docs/_includes', { recursive: true });
copyFileSync('README.md', 'docs/_includes/package-readme.md');
copyFileSync('CONTRIBUTING.md', 'docs/_includes/contributing.md');
