import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:google_sign_in/google_sign_in.dart';

abstract interface class AccountSession {
  Stream<String?> get account;
  Stream<AccountIdentity?> get identities;

  Future<void> signIn();
  Future<void> signOut();
}

class AccountIdentity {
  AccountIdentity({
    required this.uid,
    required this.token,
    required this.isCurrent,
  });
  final String uid;
  final Future<String?> Function() token;
  final bool Function() isCurrent;
  final ValueNotifier<String?> rejected = ValueNotifier(null);
  bool get active => isCurrent() && rejected.value == null;
  void reject(String message) {
    if (active) rejected.value = message;
  }
}

class AccountActionException implements Exception {
  const AccountActionException(this.message);

  final String message;
}

class FirebaseAccountSession implements AccountSession {
  FirebaseAccountSession(this._auth) {
    _setUser(_auth.currentUser);
    _auth.authStateChanges().listen((user) {
      if (!_signingOut) _setUser(user);
    });
  }
  final _identityChanges = StreamController<AccountIdentity?>.broadcast(
    sync: true,
  );
  AccountIdentity? _identity;
  bool _signingOut = false;
  void _setUser(User? user) {
    late final AccountIdentity identity;
    if (user == null) {
      _identity = null;
    } else {
      identity = AccountIdentity(
        uid: user.uid,
        token: user.getIdToken,
        isCurrent: () =>
            identical(_identity, identity) &&
            _auth.currentUser?.uid == user.uid,
      );
      _identity = identity;
    }
    _identityChanges.add(_identity);
  }

  @override
  late final Stream<AccountIdentity?> identities = Stream.multi((controller) {
    final subscription = _identityChanges.stream.listen(
      controller.add,
      onError: controller.addError,
      onDone: controller.close,
    );
    controller.add(_identity);
    controller.onCancel = subscription.cancel;
  }, isBroadcast: true);

  final FirebaseAuth _auth;
  final GoogleSignIn _google = GoogleSignIn.instance;
  bool _googleInitialized = false;

  @override
  late final Stream<String?> account = _auth.authStateChanges().map(
    (user) => user == null ? null : (user.email ?? 'Google 계정'),
  );

  Future<void> _initializeGoogle() async {
    if (_googleInitialized) return;
    await _google.initialize();
    _googleInitialized = true;
  }

  @override
  Future<void> signIn() async {
    try {
      await _initializeGoogle();
      final account = await _google.authenticate();
      final token = account.authentication.idToken;
      if (token == null || token.isEmpty) {
        throw const AccountActionException('Google 인증을 완료하지 못했습니다.');
      }
      await _auth.signInWithCredential(
        GoogleAuthProvider.credential(idToken: token),
      );
    } on GoogleSignInException catch (error) {
      if (error.code == GoogleSignInExceptionCode.canceled) return;
      if (error.code == GoogleSignInExceptionCode.clientConfigurationError ||
          error.code == GoogleSignInExceptionCode.providerConfigurationError) {
        throw const AccountActionException('Google 로그인 설정을 확인해 주세요.');
      }
      throw const AccountActionException('Google 로그인에 실패했습니다. 다시 시도해 주세요.');
    } on FirebaseAuthException catch (error) {
      if (error.code == 'network-request-failed') {
        throw const AccountActionException('연결 상태를 확인하고 다시 시도해 주세요.');
      }
      if (error.code == 'operation-not-allowed') {
        throw const AccountActionException('Google 로그인 설정을 확인해 주세요.');
      }
      throw const AccountActionException('Google 로그인에 실패했습니다. 다시 시도해 주세요.');
    }
  }

  @override
  Future<void> signOut() async {
    _signingOut = true;
    _setUser(null);
    try {
      await _auth.signOut();
    } finally {
      _signingOut = false;
      _setUser(_auth.currentUser);
    }
    try {
      await _initializeGoogle();
      await _google.signOut();
    } on Exception {
      throw const AccountActionException(
        '앱에서 로그아웃했지만 Google 계정 선택을 초기화하지 못했습니다.',
      );
    }
  }
}
