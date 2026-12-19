/**
 * matlab.ts —— 注册 MATLAB 语言（Monarch tokenizer）
 * MATLAB 语法要点：% 行注释 / %{ %} 块注释 / 单引号字符串('')转义 / 关键字与内置函数
 */
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';

export function registerMatlab() {
  if (monaco.languages.getLanguages().some((l) => l.id === 'matlab')) return;
  monaco.languages.register({ id: 'matlab', extensions: ['.m'], aliases: ['MATLAB', 'matlab'] });
  monaco.languages.setMonarchTokensProvider('matlab', {
    defaultToken: '',
    tokenPostfix: '.matlab',
    keywords: [
      'function', 'end', 'if', 'elseif', 'else', 'for', 'while', 'switch', 'case', 'otherwise',
      'break', 'continue', 'return', 'global', 'persistent', 'parfor', 'spmd', 'try', 'catch',
      'classdef', 'properties', 'methods', 'events', 'enumeration', 'arguments', 'true', 'false', 'inf', 'nan',
    ],
    builtins: [
      'disp', 'fprintf', 'sprintf', 'input', 'plot', 'scatter', 'bar', 'histogram', 'subplot',
      'zeros', 'ones', 'rand', 'randn', 'randi', 'eye', 'diag', 'linspace', 'logspace', 'size',
      'length', 'numel', 'sum', 'mean', 'std', 'var', 'min', 'max', 'abs', 'sqrt', 'exp', 'log', 'log10',
      'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'round', 'floor', 'ceil', 'fix', 'mod', 'rem',
      'inv', 'det', 'rank', 'eig', 'svd', 'pinv', 'norm', 'transpose', 'reshape', 'repmat', 'cat',
      'find', 'sort', 'unique', 'diff', 'cumsum', 'cumprod', 'polyfit', 'polyval', 'interp1',
      'syms', 'sym', 'diff', 'int', 'solve', 'dsolve', 'simplify', 'subs', 'latex', 'matlabFunction',
      'xlabel', 'ylabel', 'title', 'legend', 'grid', 'hold', 'axis', 'figure', 'saveas', 'print',
      'readmatrix', 'readtable', 'writematrix', 'writetable', 'table', 'categorical', 'ismissing',
      'isnan', 'isempty', 'exist', 'isequal', 'num2str', 'str2num', 'strsplit', 'strjoin', 'contains',
      'datetime', 'now', 'pause', 'error', 'warning', 'eval', 'feval', 'tic', 'toc',
    ],
    operators: /[+\-*/^=<>~&|]+/,
    tokenizer: {
      root: [
        [/[a-zA-Z_]\w*/, { cases: { '@keywords': 'keyword', '@builtins': 'type.identifier', '@default': 'identifier' } }],
        [/'.*?(?:''[^']*?)*'/, 'string'],
        [/%.*$/, 'comment'],
        { include: '@whitespace' },
        [/[{}()[\]]/, '@brackets'],
        [/\d*\.\d+([eE][-+]?\d+)?[ij]?/, 'number.float'],
        [/\d+[eE][-+]?\d+[ij]?/, 'number.float'],
        [/\d+[ij]?/, 'number'],
        [/@operators/, 'operator'],
        [/[;,.]/, 'delimiter'],
      ],
      whitespace: [
        [/[ \t\r\n]+/, 'white'],
        [/%\{/, 'comment', '@blockcomment'],
      ],
      blockcomment: [
        [/[^%{]+/, 'comment'],
        [/[%{]+/, 'comment'],
        [/%\}/, 'comment', '@pop'],
      ],
    },
  });
}
