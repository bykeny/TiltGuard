using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace TiltGuard.API.Migrations
{
    /// <inheritdoc />
    public partial class AddMatchIdempotencyAndUserLink : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AlterColumn<string>(
                name: "revenuecat_app_user_id",
                table: "users",
                type: "character varying(128)",
                maxLength: 128,
                nullable: true,
                oldClrType: typeof(string),
                oldType: "text",
                oldNullable: true);

            migrationBuilder.AddColumn<Guid>(
                name: "client_match_id",
                table: "match_logs",
                type: "uuid",
                nullable: true);

            migrationBuilder.CreateIndex(
                name: "ux_match_logs_session_client_match",
                table: "match_logs",
                columns: new[] { "session_id", "client_match_id" },
                unique: true,
                filter: "client_match_id IS NOT NULL");

            migrationBuilder.AddForeignKey(
                name: "fk_match_logs_users_user_id",
                table: "match_logs",
                column: "user_id",
                principalTable: "users",
                principalColumn: "id",
                onDelete: ReferentialAction.Cascade);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropForeignKey(
                name: "fk_match_logs_users_user_id",
                table: "match_logs");

            migrationBuilder.DropIndex(
                name: "ux_match_logs_session_client_match",
                table: "match_logs");

            migrationBuilder.DropColumn(
                name: "client_match_id",
                table: "match_logs");

            migrationBuilder.AlterColumn<string>(
                name: "revenuecat_app_user_id",
                table: "users",
                type: "text",
                nullable: true,
                oldClrType: typeof(string),
                oldType: "character varying(128)",
                oldMaxLength: 128,
                oldNullable: true);
        }
    }
}
