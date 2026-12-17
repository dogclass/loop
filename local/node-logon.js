'use strict';
// 计划任务只保存版本和数据目录。窗口和节点继续走正常的启动、登记与恢复入口。
const [edition, data, control] = JSON.parse(Buffer.from(process.argv[2], 'base64').toString());
process.env.VPSC_EDITION = edition;
process.env.VPSC_DATA = data;
process.env.VPSC_CONF_DIR = control;
require('./server.js');
