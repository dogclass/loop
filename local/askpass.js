'use strict';
// ssh 要密码（或私钥口令）时调这个程序（经 askpass.cmd），把发行版登录页填的密码原样交回去。
// 密码只在本次登录的进程环境变量里，不落盘。
process.stdout.write((process.env.VPSC_ASKPASS_SECRET || '') + '\n');
