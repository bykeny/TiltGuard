using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace TiltGuard.API.Migrations
{
    /// <inheritdoc />
    public partial class AddRevenueCatEventOrdering : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "revenuecat_last_event_at",
                table: "users",
                type: "timestamp with time zone",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "revenuecat_last_event_at",
                table: "users");
        }
    }
}
