import { Module } from '@nestjs/common';
import { SessionsModule } from '../sessions/sessions.module.js';
import { UsersModule } from '../users/users.module.js';
import { LoginController } from './login.controller.js';
import { InteractionController } from './interaction.controller.js';
import { OidcModule } from '../oidc/oidc.module.js';
import { PasswordGate, PasswordLockout } from './password-gate.js';

@Module({
  imports: [UsersModule, SessionsModule, OidcModule],
  controllers: [LoginController, InteractionController],
  providers: [
    // The ledger takes a clock so its expiry can be tested without waiting; a
    // factory provider keeps that seam out of the injector's way.
    { provide: PasswordLockout, useFactory: () => new PasswordLockout() },
    PasswordGate,
  ],
})
export class LoginModule {}
