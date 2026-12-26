"""命令行管理账号（在 backend 目录下执行）。

用法：
    python manage_users.py list
    python manage_users.py create 13800138000 初始密码 [--admin]
    python manage_users.py reset 13800138000 新密码
    python manage_users.py phone 13800138000 13900139000

忘记密码时：管理员在自己的服务器/电脑上运行 reset 即可重置；
第一个创建的账号会自动认领库里还没归属的老会话。
"""

import argparse
import re
import sys

import store

PHONE_RE = re.compile(r"^1[3-9]\d{9}$")
MIN_PASSWORD = 6


def normalize_phone(raw: str) -> str:
    digits = re.sub(r"\D", "", raw or "")
    if digits.startswith("86") and len(digits) == 13:
        digits = digits[2:]
    return digits


def check_phone(raw: str) -> str:
    phone = normalize_phone(raw)
    if not PHONE_RE.match(phone):
        sys.exit(f"手机号格式不对：{raw}（需要 11 位大陆手机号）")
    return phone


def check_password(password: str) -> str:
    if len(password) < MIN_PASSWORD:
        sys.exit(f"密码至少 {MIN_PASSWORD} 位")
    return password


def cmd_list(_args) -> None:
    users = store.list_users()
    if not users:
        print("还没有任何账号。用 create 子命令创建一个：python manage_users.py create 13800138000 密码")
        return
    print(f"{'手机号':<14} {'角色':<6} 创建时间")
    for u in users:
        role = "管理员" if u["isAdmin"] else "普通"
        print(f"{u['phone']:<14} {role:<6} {u['createdAt']}")


def cmd_create(args) -> None:
    phone = check_phone(args.phone)
    password = check_password(args.password)
    user = store.create_user(phone, password, is_admin=args.admin)
    if user is None:
        sys.exit(f"手机号 {phone} 已存在，如需改密码请用 reset 子命令")
    role = "管理员" if user["isAdmin"] else "普通用户"
    print(f"已创建{role}：{phone}")


def cmd_reset(args) -> None:
    phone = check_phone(args.phone)
    password = check_password(args.password)
    if not store.reset_password_by_phone(phone, password):
        sys.exit(f"没有找到手机号为 {phone} 的账号")
    print(f"已重置 {phone} 的密码；该账号已有的登录态全部失效，请用新密码登录")


def cmd_phone(args) -> None:
    old = check_phone(args.old_phone)
    new = check_phone(args.new_phone)
    if old == new:
        sys.exit("新旧手机号一样，无需修改")
    if not store.change_phone(old, new):
        sys.exit(f"修改失败：{old} 不存在，或 {new} 已被占用")
    print(f"已把账号 {old} 改为 {new}（密码和历史会话不变）")


def main() -> None:
    parser = argparse.ArgumentParser(description="聊天软件账号管理")
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("list", help="列出所有账号").set_defaults(func=cmd_list)

    p_create = sub.add_parser("create", help="新建账号")
    p_create.add_argument("phone")
    p_create.add_argument("password")
    p_create.add_argument("--admin", action="store_true", help="设为管理员")
    p_create.set_defaults(func=cmd_create)

    p_reset = sub.add_parser("reset", help="重置某个账号的密码")
    p_reset.add_argument("phone")
    p_reset.add_argument("password", help="新的密码")
    p_reset.set_defaults(func=cmd_reset)

    p_phone = sub.add_parser("phone", help="修改账号手机号")
    p_phone.add_argument("old_phone")
    p_phone.add_argument("new_phone")
    p_phone.set_defaults(func=cmd_phone)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
