#!/usr/bin/python3 -I
"""Root-owned Linux helper for one canonical virtual mailbox. No mail is sent."""
from contextlib import contextmanager
import fcntl
import json
import os
import pwd
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path


class Conflict(Exception):
    pass


class OwnershipConflict(Conflict):
    pass


def regular(path):
    mode = path.lstat().st_mode
    if not stat.S_ISREG(mode):
        raise Conflict(f"Expected a regular file at {path}")
    return path.read_text(encoding='utf-8')


def replace_file(path, text, mode, uid, gid):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as out:
        tmp = Path(out.name)
        try:
            out.write(text)
            out.flush()
            os.fchown(out.fileno(), uid, gid)
            os.fchmod(out.fileno(), mode)
            os.fsync(out.fileno())
            os.replace(tmp, path)
            fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            tmp.unlink(missing_ok=True)


def map_lines(text):
    # Postfix ignores blank and comment lines between a key and its continuation.
    key = None
    for line in text.splitlines(keepends=True):
        value = line.strip()
        if not value or value.startswith('#'):
            yield None, False, line
        elif line[0].isspace() and key is not None:
            yield key, True, line
        else:
            key = value.split()[0].lower()
            yield key, False, line


def entries(text, key):
    result = []
    for candidate, continuation, line in map_lines(text):
        if candidate != key:
            continue
        if continuation:
            result[-1] += ' ' + line.strip()
        else:
            fields = line.split(None, 1)
            result.append(fields[1].strip() if len(fields) == 2 else '')
    return result


def run(args, allow_missing=False):
    result = subprocess.run(args, env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin'},
                            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=12)
    if result.returncode and not (allow_missing and result.returncode == 1 and not result.stderr.strip()):
        raise Conflict(f"{Path(args[0]).name} verification failed")
    return result.stdout.strip()


def ensure_maildir(path, uid, gid):
    for directory in [path, *(path / name for name in ('cur', 'new', 'tmp'))]:
        try:
            directory.mkdir(mode=0o700)
        except FileExistsError:
            pass
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            st = os.fstat(fd)
            if st.st_uid not in (0, uid):
                raise Conflict("Existing Maildir has another owner")
            os.fchown(fd, uid, gid)
            os.fchmod(fd, 0o700)
        finally:
            os.close(fd)


def valid_address(address, domain=None):
    return isinstance(address, str) and len(address) <= 254 and '..' not in address and bool(
        re.fullmatch(r'[a-zA-Z0-9_%+.-]+@[a-zA-Z0-9.-]+', address)
    ) and (domain is None or (address == address.lower() and address.rsplit('@', 1)[1] == domain))


def validate_mailbox(address, domain):
    if not valid_address(address, domain) or len(address) > 100 or not re.fullmatch(
        r'[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?@[a-z0-9.-]+', address
    ):
        raise Conflict("Invalid mailbox address or domain")


@contextmanager
def routing_lock(state_dir):
    state_dir.mkdir(mode=0o700, exist_ok=True)
    if not stat.S_ISDIR(state_dir.lstat().st_mode) or state_dir.stat().st_uid != os.geteuid() or state_dir.stat().st_mode & 0o077:
        raise Conflict("Unsafe state directory")
    fd = os.open(state_dir / 'lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'rb') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def query(path, key, command):
    return command(['/usr/sbin/postmap', '-q', key, 'hash:' + str(path)], allow_missing=True)


def safe_stat(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise Conflict(f"Expected a regular file at {path}")
    return info


def publish_map(path, text, command):
    # Compile off to the side. A failed compiler leaves the live lookup database
    # and source intact. Rename the complete database over the old one.
    source = safe_stat(path)
    live = Path(str(path) + '.db')
    database = safe_stat(live) if os.path.lexists(live) else source
    fd, name = tempfile.mkstemp(prefix='.' + path.name + '-', dir=path.parent)
    os.close(fd)
    staged = Path(name)
    compiled = Path(name + '.db')
    try:
        replace_file(staged, text, stat.S_IMODE(source.st_mode), source.st_uid, source.st_gid)
        command(['/usr/sbin/postmap', 'hash:' + str(staged)])
        with compiled.open('rb') as stream:
            os.fchown(stream.fileno(), database.st_uid, database.st_gid)
            os.fchmod(stream.fileno(), stat.S_IMODE(database.st_mode))
            os.fsync(stream.fileno())
        if regular(path) != text:
            os.replace(staged, path)
        os.replace(compiled, live)
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        staged.unlink(missing_ok=True)
        compiled.unlink(missing_ok=True)


def updated_entry(text, address, value):
    result = ''.join(line for key, _, line in map_lines(text) if key != address)
    if value is not None:
        result += ('' if not result or result.endswith('\n') else '\n') + f'{address}    {value}\n'
    return result


def reject_alias(aliases, domain, address, command):
    content = regular(aliases)
    for key in (address, '@' + domain):
        if entries(content, key) or query(aliases, key, command):
            raise Conflict("Forwarding alias conflicts with mailbox")


def provision(address, owner_key, *, domain, state_dir, mail_root, maps, aliases,
              uid, gid, command=run, adopt=False):
    validate_mailbox(address, domain)
    if not isinstance(owner_key, str) or not re.fullmatch(r'[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}', owner_key):
        raise Conflict("Invalid ownership key")
    with routing_lock(state_dir):
        if os.path.lexists(state_dir / (address + '.retired')):
            raise OwnershipConflict("Mailbox address has been retired")
        directory = mail_root / address
        marker = state_dir / address
        if mail_root.resolve() != mail_root or not mail_root.is_dir():
            raise Conflict("Unsafe Maildir root")
        map_text = regular(maps)
        mapped = entries(map_text, address)
        if mapped and mapped != [address + '/']:
            raise Conflict("Conflicting or duplicate Postfix mailbox mapping")
        reject_alias(aliases, domain, address, command)
        compiled = query(maps, address, command)
        if compiled and compiled != address + '/':
            raise Conflict("Compiled Postfix mailbox mapping conflicts")
        if os.path.lexists(marker):
            if regular(marker).strip() != owner_key:
                raise OwnershipConflict("Host ownership marker differs from reservation")
        else:
            has_resources = os.path.lexists(directory) or mapped or compiled
            if has_resources and not adopt:
                raise OwnershipConflict("Existing mailbox needs verified owner adoption")
            if adopt and not has_resources:
                raise Conflict("No pre-existing resources to adopt")
            if os.path.lexists(directory):
                st = directory.lstat()
                if not stat.S_ISDIR(st.st_mode) or st.st_uid != uid:
                    raise OwnershipConflict("Cannot adopt a mailbox with unexpected type or owner")
            replace_file(marker, owner_key + '\n', 0o600, os.geteuid(), os.getegid())
        if adopt:
            return
        ensure_maildir(directory, uid, gid)
        publish_map(maps, map_text if mapped else updated_entry(map_text, address, address + '/'), command)
        if query(maps, address, command) != address + '/':
            raise Conflict("Rebuilt Postfix mapping differs")
        command(['/usr/bin/systemctl', 'reload', 'postfix'])
        # Match the account that owns the Maildir, in addition to its path.
        for field, expected in (('uid', uid), ('gid', gid)):
            value = command(['/usr/bin/doveadm', 'user', '-f', field, address])
            if value not in (str(expected), 'vmail'):
                raise Conflict('Dovecot virtual user identity differs from Maildir ownership')
        home = command(['/usr/bin/doveadm', 'user', '-f', 'home', address])
        if Path(home) != directory:
            raise Conflict("Dovecot home differs from the provisioned Maildir")


def change_mailbox(operation, address, target, owner_key, *, domain, state_dir, mail_root, maps, aliases,
                   uid, gid, command=run):
    validate_mailbox(address, domain)
    if (not isinstance(target, str) or
            (target != address and not re.fullmatch(r'[a-z_][a-z0-9_.-]{0,63}', target))):
        raise Conflict("Invalid legacy mailbox name")
    with routing_lock(state_dir):
        marker = state_dir / address
        retired = state_dir / (address + '.retired')
        present_key = regular(marker).strip() if os.path.lexists(marker) else None
        if present_key and not re.fullmatch(r'[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}', present_key):
            raise OwnershipConflict("Invalid host ownership marker")
        text = regular(maps)
        if present_key != owner_key and (present_key or operation != 'delete' or
                os.path.lexists(mail_root / target) or entries(text, address) or query(maps, address, command)):
            raise OwnershipConflict("Host ownership marker differs from reservation")
        if any(value != target + '/' for value in entries(text, address)) or query(maps, address, command) not in ('', target + '/'):
            raise OwnershipConflict("Postfix maps contain a different mailbox target")
        if operation == 'repair':
            if os.path.lexists(retired):
                raise OwnershipConflict("Mailbox address has been retired")
            reject_alias(aliases, domain, address, command)
            directory = mail_root / target
            if mail_root.resolve() != mail_root:
                raise Conflict("Unsafe Maildir root")
            if not directory.is_dir():
                raise Conflict("Restore or verify the existing Maildir before repairing its route")
            if target != address:
                account = pwd.getpwnam(target)
                uid, gid = account.pw_uid, account.pw_gid
            ensure_maildir(directory, uid, gid)
            value = target + '/'
        else:
            # Leave existing mail and any alias owned by another service alone.
            # The tombstone also blocks a delayed repair after interrupted deletion.
            replace_file(retired, target + '\n', 0o600, os.geteuid(), os.getegid())
            value = None
        publish_map(maps, updated_entry(text, address, value), command)
        if query(maps, address, command) != (value or ''):
            raise Conflict("Compiled mailbox lookup differs")
        command(['/usr/bin/systemctl', 'reload', 'postfix'])
        if operation == 'delete' and present_key and target == address:
            archive_virtual_maildir(mail_root, address, present_key)


def archive_virtual_maildir(mail_root, address, owner_key):
    if mail_root.resolve() != mail_root or not mail_root.is_dir():
        raise Conflict("Unsafe Maildir root")
    archive = mail_root / '.owtranet-retired'
    archive.mkdir(mode=0o700, exist_ok=True)
    info = archive.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise Conflict("Unsafe Maildir archive directory")
    source = mail_root / address
    if not os.path.lexists(source):
        return
    target = archive / (address + '-' + owner_key)
    if not stat.S_ISDIR(source.lstat().st_mode) or os.path.lexists(target):
        raise OwnershipConflict("Review existing archive and Maildir before retrying retirement")
    source.rename(target)



def alias_entry(text, address, recipients, *, domain, state_dir, maps, command):
    if not valid_address(address, domain):
        raise Conflict("Invalid group alias")
    if not isinstance(recipients, list) or not all(valid_address(value) for value in recipients):
        raise Conflict("Invalid group alias recipient")
    if recipients and (entries(regular(maps), address) or query(maps, address, command) or
                       os.path.lexists(state_dir / address) or os.path.lexists(state_dir / (address + '.retired'))):
        raise Conflict("Group alias conflicts with mailbox")
    return updated_entry(text, address, ', '.join(recipients) or None)


def change_alias(address, recipients, *, domain, state_dir, maps, aliases, command=run, **_):
    with routing_lock(state_dir):
        text = alias_entry(regular(aliases), address, recipients, domain=domain, state_dir=state_dir,
                           maps=maps, command=command)
        publish_map(aliases, text, command)
        command(['/usr/bin/systemctl', 'reload', 'postfix'])


def sync_aliases(database, *, domain, state_dir, maps, aliases, command=run, **_):
    if not re.fullmatch(r'[a-zA-Z0-9_]+', database):
        raise Conflict("Invalid database name")
    # Read membership while holding the host lock. Cooperating API writers
    # reconcile their committed membership after taking this same lock.
    with routing_lock(state_dir):
        rows = command(['/usr/bin/mysql', '--batch', '--skip-column-names', database, '-e', """
            SELECT g.email_alias, IF(g.is_active, CASE WHEN EXISTS (
              SELECT 1 FROM server_email_accounts a WHERE a.linked_user_id=u.id
                AND a.email_address=u.company_email AND a.routing_state='retiring'
            ) THEN u.email ELSE COALESCE(u.company_email,u.email,'') END, '')
            FROM `groups` g LEFT JOIN group_members gm ON gm.group_id=g.id
            LEFT JOIN users u ON u.id=gm.user_id
            WHERE g.email_alias IS NOT NULL AND g.email_alias <> ''
            ORDER BY g.email_alias,u.id
        """])
        desired = {}
        for line in rows.splitlines():
            address, _, recipient = line.partition('\t')
            values = desired.setdefault(address.lower(), [])
            if recipient:
                values.append(recipient)
        text = regular(aliases)
        for address, recipients in desired.items():
            text = alias_entry(text, address, recipients, domain=domain, state_dir=state_dir, maps=maps, command=command)
        publish_map(aliases, text, command)
        command(['/usr/bin/systemctl', 'reload', 'postfix'])


def main():
    args = sys.argv[1:]
    if os.geteuid() != 0 or (args not in ([], ['--adopt-verified']) and not (len(args) == 2 and args[0] == '--sync')):
        raise Conflict("Invalid helper invocation")
    account = pwd.getpwnam('vmail')
    settings = dict(domain=regular(Path('/etc/owtranet-mail-domain')).strip().lower(),
                    state_dir=Path('/var/lib/owtranet-mail-owners'), mail_root=Path('/var/mail'),
                    maps=Path('/etc/postfix/virtual_mailbox_maps'), aliases=Path('/etc/postfix/virtual'),
                    uid=account.pw_uid, gid=account.pw_gid)
    if len(args) == 2:
        return sync_aliases(args[1], **settings)
    data = sys.stdin.buffer.read(131073)
    if len(data) > 131072:
        raise Conflict("Routing request too large")
    record = json.loads(data)
    operation = record.get('operation', 'provision')
    address = record['address']
    if args or operation == 'provision':
        provision(address, record['owner_key'], **settings, adopt=bool(args))
    elif operation in ('repair', 'delete'):
        change_mailbox(operation, address, record['target'], record.get('owner_key'), **settings)
    elif operation == 'alias':
        change_alias(address, record['recipients'], **settings)
    else:
        raise Conflict("Unsupported routing operation")


if __name__ == '__main__':
    try:
        main()
    except OwnershipConflict as error:
        print(str(error), file=sys.stderr)
        sys.exit(76)
    except (Conflict, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f'Provisioning stopped: {error}', file=sys.stderr)
        sys.exit(1)
