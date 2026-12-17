// 手机上不走这个入口（走 lib.rs 的 mobile_entry_point）；留着是为了在电脑上也能编过、跑起来看一眼。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    loop_mobile_lib::run()
}
