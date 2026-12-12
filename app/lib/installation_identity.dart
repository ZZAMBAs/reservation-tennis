import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

class InstallationIdentity {
  const InstallationIdentity(this.id, this.secret);
  final String id;
  final String secret;
}

abstract interface class IdentityStorage {
  Future<String?> read();
  Future<void> write(String value);
}

class SecureIdentityStorage implements IdentityStorage {
  const SecureIdentityStorage(this.storage);
  final FlutterSecureStorage storage;
  static const _key = 'installation_identity_v1';
  @override
  Future<String?> read() => storage.read(key: _key);
  @override
  Future<void> write(String value) => storage.write(key: _key, value: value);
}

class IdentityStorageException implements Exception {
  const IdentityStorageException();
}

typedef RandomBytes = List<int> Function(int count);

class InstallationIdentityRepository {
  InstallationIdentityRepository(this.storage, {RandomBytes? randomBytes})
    : _randomBytes = randomBytes ?? _secureBytes;
  factory InstallationIdentityRepository.platform() =>
      InstallationIdentityRepository(
        const SecureIdentityStorage(FlutterSecureStorage()),
      );
  final IdentityStorage storage;
  final RandomBytes _randomBytes;

  // All repository instances in this isolate share the same creation queue.
  static Future<void> _queue = Future.value();

  static List<int> _secureBytes(int count) {
    final random = Random.secure();
    return List.generate(count, (_) => random.nextInt(256));
  }

  Future<InstallationIdentity> getOrCreate() {
    final completer = Completer<InstallationIdentity>();
    _queue = _queue.then((_) async {
      try {
        final existing = await storage.read();
        if (existing != null) {
          completer.complete(_decode(existing));
          return;
        }
        String generate(int count) {
          final bytes = _randomBytes(count);
          if (bytes.length != count || bytes.any((v) => v < 0 || v > 255)) {
            throw const IdentityStorageException();
          }
          return base64UrlEncode(bytes).replaceAll('=', '');
        }

        final id = generate(16);
        final secret = generate(32);
        final record = jsonEncode({'version': 1, 'id': id, 'secret': secret});
        await storage.write(record);
        final saved = await storage.read();
        if (saved != record) throw const IdentityStorageException();
        completer.complete(_decode(saved!));
      } catch (_) {
        completer.completeError(const IdentityStorageException());
      }
    });
    return completer.future;
  }

  static InstallationIdentity _decode(String record) {
    final value = jsonDecode(record);
    bool valid(dynamic input, int bytes) {
      if (input is! String || !RegExp(r'^[A-Za-z0-9_-]+$').hasMatch(input)) {
        return false;
      }
      try {
        final decoded = base64Url.decode(base64Url.normalize(input));
        return decoded.length == bytes &&
            base64UrlEncode(decoded).replaceAll('=', '') == input;
      } catch (_) {
        return false;
      }
    }

    if (value is! Map ||
        value['version'] != 1 ||
        !valid(value['id'], 16) ||
        !valid(value['secret'], 32)) {
      throw const IdentityStorageException();
    }
    return InstallationIdentity(
      value['id'] as String,
      value['secret'] as String,
    );
  }
}
