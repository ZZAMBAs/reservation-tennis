import 'package:firebase_auth/firebase_auth.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import 'account_card.dart';
import 'account_session.dart';
import 'reservation_api.dart';
import 'api_content.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  AccountSession? accountSession;
  if (!kIsWeb && defaultTargetPlatform == TargetPlatform.android) {
    try {
      await Firebase.initializeApp();
      accountSession = FirebaseAccountSession(FirebaseAuth.instance);
    } on PlatformException catch (error) {
      // FlutterFire reports absent Android resources as a platform error.
      final missingConfig =
          error.code == 'Exception' &&
          (error.message?.startsWith(
                'java.lang.Exception: Failed to load FirebaseOptions from resource.',
              ) ??
              false);
      if (!kDebugMode || !missingConfig) rethrow;
      debugPrint('Android debug build started without Firebase configuration.');
    }
  }
  final api = accountSession == null
      ? null
      : ReservationApi(
          const String.fromEnvironment(
            'API_BASE_URL',
            defaultValue: 'http://10.0.2.2:3000',
          ),
          () =>
              FirebaseAuth.instance.currentUser?.getIdToken() ??
              Future.value(null),
        );
  runApp(TennisReservationApp(accountSession: accountSession, api: api));
}

class TennisReservationApp extends StatelessWidget {
  const TennisReservationApp({super.key, this.accountSession, this.api});

  final AccountSession? accountSession;
  final ReservationApi? api;

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: '테니스장 알림',
      debugShowCheckedModeBanner: false,
      theme: ThemeData(
        colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xFF183C30)),
      ),
      home: ReservationShell(accountSession: accountSession, api: api),
    );
  }
}

class ReservationShell extends StatefulWidget {
  const ReservationShell({super.key, this.accountSession, this.api});

  final AccountSession? accountSession;
  final ReservationApi? api;

  @override
  State<ReservationShell> createState() => _ReservationShellState();
}

class _ReservationShellState extends State<ReservationShell> {
  int _selectedIndex = 0;
  int _homeRevision = 0;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(_selectedIndex == 0 ? '테니스장 알림' : '마이페이지')),
      body: IndexedStack(
        index: _selectedIndex,
        children: [
          ApiContent(
            key: ValueKey(_homeRevision),
            session: widget.accountSession,
            api: widget.api,
            home: true,
          ),
          MyPage(
            accountSession: widget.accountSession,
            api: widget.api,
            onSaved: () => setState(() => _homeRevision++),
          ),
        ],
      ),
      bottomNavigationBar: NavigationBar(
        selectedIndex: _selectedIndex,
        onDestinationSelected: (index) =>
            setState(() => _selectedIndex = index),
        destinations: const [
          NavigationDestination(
            icon: Icon(Icons.home_outlined),
            selectedIcon: Icon(Icons.home),
            label: '홈',
          ),
          NavigationDestination(
            icon: Icon(Icons.person_outline),
            selectedIcon: Icon(Icons.person),
            label: '마이페이지',
          ),
        ],
      ),
    );
  }
}

class MyPage extends StatelessWidget {
  const MyPage({super.key, this.accountSession, this.api, this.onSaved});
  final AccountSession? accountSession;
  final ReservationApi? api;
  final VoidCallback? onSaved;
  @override
  Widget build(BuildContext context) {
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        AccountCard(session: accountSession),
        ApiContent(
          session: accountSession,
          api: api,
          home: false,
          onSaved: onSaved,
        ),
      ],
    );
  }
}
